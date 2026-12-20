import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { normalizeTirionUsage, runTirion } from '../adapters/tirion.js';
import { isolatedExecutor } from '../adapters/regression.js';
import { monitorPublications } from '../adapters/monitoring.js';
import { startNightshift, resumeNightshift } from './nightshift.js';
import { WorkflowPersistence } from './persistence.js';
import { ensureSeparateStorage, targetInput } from './planning.js';
import { sensitive } from './repair-prompt.js';

const minute = 60000;
const defaults = { durationMs: 360 * minute, intervalMs: 15 * minute, maxAttempts: 1, maxUsdMicros: null, maxTokens: null };
const hash = value => createHash('sha256').update(value).digest('hex');
const iso = time => new Date(time).toISOString();
const uncertain = 'reconciliation_required';
function check(ok) {
  if (!ok) throw new Error('Invalid overnight authorization, clock or evidence');
}

function configuration(options, repo, saved) {
  const target = targetInput({ ...saved?.target, ...Object.fromEntries(['repository', 'projectKey', 'branch', 'baselineCommit']
    .filter(key => options[key] !== undefined).map(key => [key, options[key]])), env: options.env });
  const limits = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = options[key] ?? saved?.limits[key] ?? fallback;
    check((fallback === null && value === null) || (Number.isSafeInteger(value) && value >= 0));
    limits[key] = value;
  }
  check(limits.intervalMs > 0 && limits.durationMs > 0);
  const config = { sourceDigest: hash(repo), target, limits, execute: true, publish: options.publish ?? false };
  check(!saved || isDeepStrictEqual(saved, config));
  return config;
}

// Commit state and the exact next line together. A crash during append leaves at most
// one missing suffix; never truncate a conflicting log or append the event twice.
function journal(store, state, now, secrets) {
  const path = join(store.dir, 'activity.jsonl');
  const digest = createHash('sha256');
  let offset = 0;
  function append(line, written = 0) {
    if (line.length > written) fs.appendFileSync(path, line.subarray(written), { mode: 0o600, flush: true });
    digest.update(line);
    offset += line.length;
  }
  if (state.log) {
    const { bytes, prefix, event } = state.log;
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });
    const line = Buffer.from(`${JSON.stringify(event)}\n`);
    check(!stat || (stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077) && stat.size <= bytes + line.length));
    const data = stat ? fs.readFileSync(path) : Buffer.alloc(0);
    check(data.length >= bytes && hash(data.subarray(0, bytes)) === prefix
      && data.subarray(bytes).equals(line.subarray(0, data.length - bytes)));
    digest.update(data.subarray(0, bytes));
    offset = bytes;
    append(line, data.length - bytes);
  }
  return (type, fields = {}) => {
    const at = now();
    check(Number.isSafeInteger(at) && at >= state.updatedAt);
    const span = at - state.updatedAt;
    const { timing } = state;
    if (type === 'resumed') {
      // The process could have died anywhere after the last commit. This interval is not measured downtime.
      timing.restarts++;
      timing.unobservedMs += span;
      fields.gap = { from: iso(state.updatedAt), to: iso(at), unobservedMs: span, downtimeMs: null };
    } else if (state.log?.event.type === 'idle') {
  const expected = Date.parse(state.log.event.until);
  check(Number.isFinite(expected));

  const delay = Math.min(span, Math.max(0, at - expected));
  const gap = delay > 60000 ? delay : 0;

  timing.idleWindowMs += span - gap;
  timing.unobservedMs += gap;

  timing.maxWakeDelayMs = Math.max(
    timing.maxWakeDelayMs ?? 0,
    delay
  );

  if (gap > 0) {
    timing.lateWakeups = (timing.lateWakeups ?? 0) + 1;
    fields.wakeGap = {
      expectedAt: iso(expected),
      observedAt: iso(at),
      unobservedMs: gap
    };
  }
} else timing.workWindowMs += span;
    state.updatedAt = at;
    const event = { timestamp: iso(at), elapsedMs: at - state.startedAt, scheduleRunId: state.runId,
      cycleRunId: state.active?.runId ?? null, type, ...fields };
    state.log = { bytes: offset, prefix: digest.copy().digest('hex'), event };
    check(!sensitive(JSON.stringify(state), secrets));
    store.saveSchedule(state);
    append(Buffer.from(`${JSON.stringify(event)}\n`));
  };
}

export function budget(state) {
  const { maxAttempts, maxUsdMicros, maxTokens } = state.config.limits;
  const { attempts, usdMicros, tokens } = state.usage;
  if (attempts >= maxAttempts) return 'ATTEMPT_LIMIT';
  if (maxUsdMicros !== null && usdMicros === null) return 'UNKNOWN_COST';
  if (maxTokens !== null && tokens === null) return 'UNKNOWN_TOKENS';
  if (maxUsdMicros !== null && usdMicros >= maxUsdMicros) return 'SPENDING_LIMIT';
  if (maxTokens !== null && tokens >= maxTokens) return 'TOKEN_LIMIT';
  return null;
}

function charge(state, raw) {
  const usage = normalizeTirionUsage(raw);
  const tokenCount = usage.total_tokens ?? (
    Number.isSafeInteger(usage.input_tokens) &&
    Number.isSafeInteger(usage.output_tokens)
      ? usage.input_tokens + usage.output_tokens
      : undefined
  );
  const { maxUsdMicros, maxTokens } = state.config.limits;
  const overshoot = {};
  for (const [key, value, limit] of [['usdMicros', usage.estimated_usd_micros, maxUsdMicros],
    ['tokens', tokenCount, maxTokens]]) {
    const previous = state.active.before[key];
    const total = previous === null ? null : previous + value;
    state.usage[key] = Number.isSafeInteger(total) ? total : null;
    if (limit !== null && Number.isSafeInteger(total) && total > limit) overshoot[key] = total - limit;
  }
  state.active.usage = usage;
  state.active.overshoot = overshoot;
  if (Object.keys(overshoot).length) state.overshoot = { cycleRunId: state.active.runId, ...overshoot };
}

function retryTime(response, at, deadline) {
  const header = response.headers?.get('retry-after');
  const remaining = response.headers?.get('x-ratelimit-remaining');
  if (response.status !== 429 && remaining !== '0' && !header
    && !(response.status === 403 && response.headers?.has('x-ratelimit-reset'))) return 0;
  const retry = header && /^\d+$/.test(header) ? at + Number(header) * 1000 : Date.parse(header);
  const reset = Number(response.headers?.get('x-ratelimit-reset')) * 1000;
  const next = Math.max(retry || 0, reset || 0);
  return Math.min(deadline, next > at ? next : at + minute);
}

function scheduledFetch(state, options, log) {
  return async (url, init) => {
    check(!options.signal?.aborted && options.now() < state.deadline && options.now() >= state.retryAt);
    const response = await (options.fetchImpl ?? globalThis.fetch)(url, init);
    const retryAt = retryTime(response, options.now(), state.deadline);
    if (retryAt > state.retryAt) {
      state.retryAt = retryAt;
      state.nextDiscoveryAt = Math.max(state.nextDiscoveryAt, retryAt);
      log('rate_limit', { retryAt: iso(retryAt) });
    }
    return response;
  };
}

function count(bucket, key) {
  bucket[key] = (bucket[key] ?? 0) + 1;
}

async function monitor(state, options, log) {
  const { monitoring, deadline, lastCycle } = state;
  const cycleRunId = lastCycle.runId;
  const { storageDir, signal, now, env } = options;
  const sweep = await monitorPublications({ storageDir, env, signal, now, deadline,
    fetchImpl: scheduledFetch(state, options, log), limited: () => now() < state.retryAt,
    alreadyObserved: id => monitoring.latest.some(item => item.publicationRunId === id && item.cycleRunId === cycleRunId),
    onObservation(observation) {
      const previous = monitoring.latest.find(item => item.publicationRunId === observation.publicationRunId);
      const intervalMs = previous ? Date.parse(observation.observedAt) - Date.parse(previous.observedAt) : null;
      const item = { cycleRunId, ...observation, intervalMs };
      if (intervalMs !== null) monitoring.maxIntervalMs = Math.max(monitoring.maxIntervalMs ?? 0, intervalMs);
      monitoring.latest = [item, ...monitoring.latest.filter(entry => entry.pullNumber !== item.pullNumber)].slice(0, 8);
      monitoring.observations++;
      count(monitoring.github, item.github.status);
      count(monitoring.sonar, item.sonar.status);
      log('pr_observed', item);
    }
  });
  monitoring.lastSweep = { ...sweep, cycleRunId, finishedAt: iso(now()) };
  monitoring.skipped += sweep.skipped;
  monitoring.invalid += sweep.invalid;
  monitoring.pending = false;
  monitoring.nextPollAt = now() + minute;
  log('monitoring_completed', monitoring.lastSweep);
}

async function runCycle(state, options, log, recovering) {
  const { active, deadline, config } = state;
  const { repo, storageDir, signal, env, now } = options;
  const expired = () => now() >= deadline;
  function allowed() {
    check(!signal?.aborted && !expired() && now() >= state.retryAt);
  }
  const request = { ...config.target, repo, storageDir, signal, env, runId: active.runId,
    execute: true, publish: config.publish, expired,
    schedule: { scheduleRunId: state.runId, deadline, monitorOnly: Boolean(active.blocked) },
    onStageCommitted(stage, childRunId, outcome) {
      log('stage_completed', { stage, childRunId, outcome });
    },
    fetchImpl: scheduledFetch(state, options, log),
    async tirion(input) {
      allowed();
      check(!active.blocked && !active.before && !budget(state));
      // Charge the slot durably before handing off. Only the provider can impose a hard call cap.
      active.before = { ...state.usage };
      state.usage = { attempts: state.usage.attempts + 1, usdMicros: null, tokens: null };
      log('repair_authorized', { attempt: state.usage.attempts, before: active.before, enforcement: 'pre_invocation' });
      const result = await (options.tirion ?? runTirion)(input);
      charge(state, result?.usage);
      log('repair_usage', { usage: active.usage, totals: state.usage, overshoot: active.overshoot });
      return result;
    },
    async executor(input) {
      if (expired() || signal?.aborted) return { error: 'CANCELLED' };
      const execute = options.executor ?? isolatedExecutor(process.env.DAWNPR_VERIFY_IMAGE);
      return execute(input);
    }
  };
  let result;
  try {
    result = await (recovering ? resumeNightshift : startNightshift)(request);
  } catch (error) {
    // Keep the active ID durable on interruption. Never replace an unrecoverable child.
    if (!recovering || error.code === 'DAWNPR_RECOVERY_CONFLICT') throw error;
    return false;
  }
  const { stages, status, runId, planningRunId, repairRunId, verificationRunId, publicationRunId } = result;
  check(runId === active.runId && isDeepStrictEqual(result.schedule, request.schedule));
  if (active.before && !active.usage) charge(state, stages.repair.usage);
  if (!active.before && stages.repair.usage) return false;
  const { intervalMs } = config.limits;
  state.failures = stages.planning.status === 'failed' ? state.failures + 1 : 0;
  const backoff = state.failures ? Math.min(15 * minute, intervalMs * 2 ** Math.min(10, state.failures)) : 0;
  state.nextDiscoveryAt = Math.max(state.retryAt, now() + Math.max(intervalMs, backoff));
  state.completedCycles++;
  if (status === 'published') state.publications++;
  count(state.outcomes.cycles, status);
  count(state.outcomes.repair, stages.repair.status);
  count(state.outcomes.verification, stages.verification.status);
  state.monitoring.pending = status !== uncertain && (status === 'published' || now() >= state.monitoring.nextPollAt);
  state.lastCycle = { runId, status };
  state.active = null;
  log('cycle_completed', { cycleRunId: runId, status, planningRunId, repairRunId, verificationRunId, publicationRunId,
    finding: result.selectedFinding, stages, reasons: result.reasons, recovery: result.recovery,
    usage: state.usage, overshoot: active.overshoot ?? {}, budgetDecision: budget(state),
    nextDiscoveryAt: iso(state.nextDiscoveryAt), backoffMs: backoff });
  return true;
}

function finish(store, state, log, reason) {
  if (!state.stopReason) {
    state.stopReason = reason;
    log('stopped', { reason, usage: state.usage, completedCycles: state.completedCycles });
  }
  const { log: cursor, ...summary } = state;
  const result = { ...summary, elapsedMs: state.updatedAt - state.startedAt, finishedAt: iso(state.updatedAt),
    status: state.stopReason === 'deadline' ? 'completed' : state.stopReason };
  store.saveSummary(result);
  return result;
}

async function drive(store, options, resume) {
  const { repo, now, signal, env, sleep } = options;
  const saved = resume ? store.loadSchedule() : null;
  const config = configuration(options, repo, saved?.config);
  const startedAt = saved?.startedAt ?? now();
  const deadline = startedAt + config.limits.durationMs;
  check(Number.isSafeInteger(startedAt) && Number.isFinite(new Date(deadline).getTime())
    && (!saved || (saved.deadline === deadline && saved.updatedAt <= now())));
  const state = saved ?? { schemaVersion: 1, runId: store.runId, config, startedAt, deadline, updatedAt: startedAt,
    nextDiscoveryAt: startedAt, retryAt: 0, failures: 0, completedCycles: 0, publications: 0, active: null,
    usage: { attempts: 0, usdMicros: 0, tokens: 0 } };
  const log = journal(store, state, now, [env.GITHUB_TOKEN, env.SONARQUBE_TOKEN]);
  const stop = reason => finish(store, state, log, reason);
  if (state.stopReason) return stop(state.stopReason);
  state.timing ??= { startedAt: iso(startedAt), restarts: 0, workWindowMs: 0, idleWindowMs: 0,
    unobservedMs: state.updatedAt - startedAt, downtimeMs: null };
  state.timing.maxWakeDelayMs ??= 0;
  state.timing.lateWakeups ??= 0;
  state.outcomes ??= { cycles: {}, repair: {}, verification: {} };
  state.monitoring ??= { pending: false, nextPollAt: 0, observations: 0, invalid: 0, skipped: 0,
    github: {}, sonar: {}, latest: [] };
  log(resume ? 'resumed' : 'started', { deadline: iso(deadline), config, usage: state.usage });
  while (true) {
    if (state.lastCycle?.status === uncertain) return stop(uncertain);
    if (signal?.aborted) return stop('cancelled');
    // The durable cycle decision precedes monitoring, so a failed observation never reopens a repair.
    if (state.monitoring.pending) {
      await monitor(state, options, log);
      continue;
    }
    const recovering = Boolean(state.active);
    const at = now();
    if (!recovering) {
      if (at >= deadline) return stop('deadline');
      const until = Math.min(state.nextDiscoveryAt, deadline, at + 24 * 60 * minute);
      if (until > at) {
        log('idle', { until: iso(until), budgetDecision: budget(state) });
        try { await sleep(until - at, signal); } catch (error) {
          if (!signal?.aborted) throw error;
        }
        check(signal?.aborted || now() > at);
        continue;
      }
      const runId = `cycle-${hash(`${state.runId}:${state.completedCycles}`)}`;
      state.active = { runId, blocked: budget(state) };
      log('cycle_intent', { budgetDecision: state.active.blocked ?? 'ALLOW', usage: state.usage });
    }
    if (!await runCycle(state, options, log, recovering)) return stop(uncertain);
  }
}

async function schedule(options, resume) {
  const { runId = resume ? undefined : randomUUID(), env = process.env, execute, publish = false, signal,
    now = Date.now, sleep = (ms, signal) => delay(ms, undefined, { signal }) } = options;
  check(execute === true && typeof publish === 'boolean' && (!publish || env.GITHUB_TOKEN)
    && (signal === undefined || signal instanceof AbortSignal) && !sensitive(JSON.stringify(runId) ?? '',
      [env.GITHUB_TOKEN, env.SONARQUBE_TOKEN]));
  const repo = fs.realpathSync(options.repo);
  const storageDir = resolve(options.storageDir ?? 'runs');
  ensureSeparateStorage(repo, storageDir);
  const store = new WorkflowPersistence(storageDir, runId);
  const childEnv = Object.freeze({ GITHUB_TOKEN: env.GITHUB_TOKEN, SONARQUBE_TOKEN: env.SONARQUBE_TOKEN,
    DAWNPR_MAX_CHANGED_FILES: env.DAWNPR_MAX_CHANGED_FILES, DAWNPR_MAX_CHANGED_LINES: env.DAWNPR_MAX_CHANGED_LINES });
  const request = { ...options, env: childEnv, repo, storageDir, now, sleep };
  if (!resume) configuration(request, repo);
  return store.withOwnership(() => drive(store, request, resume), { create: !resume });
}

export const startOvernight = options => schedule(options, false);
export const resumeOvernight = options => schedule(options, true);