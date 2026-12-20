import { normalizeTirionUsage } from '../adapters/tirion.js';
import { sensitive } from '../workflow/repair-prompt.js';
import { ruleDescription } from '../workflow/planner.js';
import { check, hash, integer, iso, oneOf, readers, same, session, time } from './evidence.js';
import { observations } from './observations.js';
import { budget } from '../workflow/overnight.js';

const stages = {
  history: ['ready'], planning: ['planned', 'no_eligible_findings'], repair: ['candidate', 'rejected'],
  verification: ['regression_passed', 'rejected'], publication: ['published', 'rejected']
};
const uncertain = 'reconciliation_required';
const increment = (bucket, key) => { bucket[key] = (bucket[key] ?? 0) + 1; };
function stageStatus(stage, status) {
  check(Object.hasOwn(stages, stage));
  return oneOf(status, [...stages[stage], 'skipped', 'failed', uncertain]);
}
function suite(raw) {
  if (raw == null) return null;
  const result = { durationMs: integer(raw.durationMs), passed: null, tests: null, failed: null };
  if (raw.tests !== undefined) {
    for (const key of ['tests', 'passed', 'failed', 'skipped', 'todo', 'cancelled']) result[key] = integer(raw[key]);
  }
  return result;
}

function timing(state, timeline) {
  let last = state.startedAt;
  const recorded = { startedAt: iso(last), workWindowMs: 0, idleWindowMs: 0, unobservedMs: 0,
    downtimeMs: null, restarts: 0, maxWakeDelayMs: 0, lateWakeups: 0 };
  function add(event) {
    const { timestamp, type, elapsedMs } = event;
    const at = time(timestamp);
    const span = integer(at - last);
    check(elapsedMs === at - state.startedAt);
    const row = { timestamp, elapsedMs, type, cycleRunId: event.cycleRunId };
    const previous = timeline.at(-1);
    if (type === 'resumed') {
      recorded.restarts++;
      recorded.unobservedMs += span;
      row.gap = { from: iso(last), to: timestamp, unobservedMs: span, downtimeMs: null };
      same(row.gap, event.gap);
    } else if (previous?.type === 'idle') {
      const delay = Math.min(span, Math.max(0, at - time(previous.until)));
      const gap = delay > 60000 ? delay : 0;
      recorded.idleWindowMs += span - gap;
      recorded.maxWakeDelayMs = Math.max(recorded.maxWakeDelayMs, delay);
      if (gap) {
        recorded.lateWakeups++;
        recorded.unobservedMs += gap;
        row.wakeGap = { expectedAt: previous.until, observedAt: timestamp, unobservedMs: gap };
      }
    } else recorded.workWindowMs += span;
    same(row.wakeGap, event.wakeGap);
    timeline.push(row);
    last = at;
    return row;
  }
  return { add, recorded };
}

function addUsage(before, usage) {
  same(normalizeTirionUsage(usage), usage);
  const sum = (prior, n) => prior !== null && Number.isSafeInteger(prior + n) ? prior + n : null;
  const tokens = usage.total_tokens ?? (usage.input_tokens + usage.output_tokens);
  return { attempts: before.attempts + 1, tokens: sum(before.tokens, tokens),
    usdMicros: sum(before.usdMicros, usage.estimated_usd_micros) };
}

function build(storageDir, runId) {
  const { root, state, events } = session(storageDir, runId);
  const { config, stopReason, startedAt, deadline } = state;
  const { limits, target } = config;
  const read = readers(root, state);
  const timeline = [], cycles = [], warnings = new Set();
  const clock = timing(state, timeline);
  const prs = observations(state, read, warnings);
  const discovered = new Set(), selected = new Set();
  const outcomes = { cycles: {}, repair: {}, verification: {} };
  let active = null, usage = { attempts: 0, tokens: 0, usdMicros: 0 }, covered = 0, polls = 0;
  function charge(raw) {
    usage = addUsage(active.before, raw);
    const value = raw.subscription_covered_usd_micros;
    covered = covered !== null && Number.isSafeInteger(covered + value) ? covered + value : null;
    active.raw = raw;
    active.charged = true;
  }
  function completed(event) {
    check(cycles.length < 512 && active);
    const { ids, findings } = read.cycle(event, active);
    const { planning, repair, verification, publication } = event.stages;
    const results = {};
    for (const name of Object.keys(stages)) results[name] = stageStatus(name, event.stages[name].status);
    const status = oneOf(event.status, ['planned', 'verified', 'published', 'failed', 'rejected', 'no_eligible_findings', uncertain]);
    if (active.attempt && !active.charged) charge(repair.usage ?? {});
    same(event.usage, usage);
    increment(outcomes.cycles, status);
    increment(outcomes.repair, repair.status);
    increment(outcomes.verification, verification.status);
    if (publication.status === 'published') prs.register(ids.publicationRunId, 'session');
    if (status === 'failed' || status === 'rejected') warnings.add('REVIEW_UNSUCCESSFUL_CYCLES');
    let discovery = null;
    if (findings) {
      polls++;
      for (const item of findings) discovered.add(item.issueKey);
      discovery = { discovered: findings.length, eligible: planning.eligibleCount,
        excluded: findings.length - planning.eligibleCount, historyExcluded: planning.rejectionCounts.HISTORY ?? 0 };
    }
    let finding = null;
    if (event.finding) {
      const { issueKey, rule } = event.finding;
      check(typeof issueKey === 'string' && /^[\w-]{1,200}$/.test(issueKey) && ruleDescription(rule));
      selected.add(issueKey);
      finding = { issueKey, rule };
    }
    cycles.push({ runId: active.id, ...ids, status, stages: results, discovery, finding,
      repairAuthorized: Boolean(active.attempt), semanticReview: 'unverified',
      regression: { baseline: suite(verification.baseline), candidate: suite(verification.candidate) } });
    active = null;
    return status;
  }
  for (const event of events) {
    const row = clock.add(event);
    const { cycleRunId: id, type } = event;
    if (type === 'cycle_intent') {
      check(!active && id === `cycle-${hash(`${runId}:${cycles.length}`)}`);
      active = { id, stages: {}, children: {}, blocked: event.budgetDecision !== 'ALLOW' };
      row.budgetDecision = budget({ config, usage }) ?? 'ALLOW';
      same(event.budgetDecision, row.budgetDecision);
    }
    const observing = type === 'pr_observed' || type === 'monitoring_completed';
    check(id === (observing ? cycles.at(-1)?.runId : active?.id ?? null));
    if (['started', 'resumed', 'cycle_intent', 'stopped'].includes(type)) same(event.usage, usage);
    switch (type) {
      case 'started':
      case 'resumed':
        check((type === 'started') === (event === events[0]) && event.deadline === iso(deadline));
        same(event.config, config);
        break;
      case 'cycle_intent': break;
      case 'stage_completed':
        row.stage = event.stage;
        row.status = stageStatus(event.stage, event.outcome.status);
        check(!active.stages[event.stage]);
        active.stages[event.stage] = event.outcome;
        active.children[event.stage] = event.childRunId;
        break;
      case 'repair_authorized':
        check(!active.blocked && !active.attempt && event.attempt === usage.attempts + 1 && event.attempt <= limits.maxAttempts);
        same(event.before, usage);
        active.before = usage;
        row.attempt = active.attempt = event.attempt;
        usage = { attempts: event.attempt, usdMicros: null, tokens: null };
        break;
      case 'repair_usage':
        check(active.attempt && !active.charged);
        charge(event.usage);
        same(usage, event.totals);
        row.totals = usage;
        break;
      case 'cycle_completed':
        row.status = completed(event);
        row.budgetDecision = budget({ config, usage });
        same(event.budgetDecision, row.budgetDecision);
        break;
      case 'idle':
        check(!active && time(event.until) <= deadline);
        row.until = event.until;
        break;
      case 'rate_limit':
        check(time(event.retryAt) <= deadline);
        row.retryAt = event.retryAt;
        break;
      case 'pr_observed': row.observation = prs.observe(event); break;
      case 'monitoring_completed':
        row.targets = integer(event.targets);
        prs.counts.invalid += row.invalid = integer(event.invalid);
        prs.counts.skipped += row.skipped = integer(event.skipped);
        break;
      case 'stopped':
        check(event === events.at(-1) && event.reason === stopReason && event.completedCycles === cycles.length);
        row.reason = stopReason;
        break;
      default: check(false);
    }
  }
  check(state.completedCycles === cycles.length && (state.active?.runId ?? null) === (active?.id ?? null));
  const last = cycles.at(-1);
  same(state.lastCycle, last ? { runId: last.runId, status: last.status } : undefined);
  same(state.usage, usage);
  same(state.outcomes, outcomes);
  same(state.timing, clock.recorded);
  if (active?.attempt && !active.charged) covered = null;
  const publications = prs.finish();
  const reconciliationRequired = stopReason === uncertain || cycles.some(c => c.status === uncertain);
  if (reconciliationRequired) warnings.add('MANUAL_RECONCILIATION_REQUIRED');
  if (!stopReason) warnings.add('SCHEDULE_NOT_FINAL');
  if (state.timing.unobservedMs) warnings.add('REVIEW_UNOBSERVED_INTERVALS');
  if (usage.tokens === null || usage.usdMicros === null) warnings.add('USAGE_UNKNOWN');
  if (state.publications) warnings.add('HUMAN_REVIEW_REQUIRED');
  if (state.overshoot) warnings.add('REVIEW_BUDGET_OVERSHOOT');
  const budgetDecision = timeline.findLast(event => event.type === 'cycle_completed')?.budgetDecision ?? null;
  const overshoot = {};
  for (const [key, limit] of [['tokens', limits.maxTokens], ['usdMicros', limits.maxUsdMicros]]) {
    if (limit !== null && usage[key] > limit) overshoot[key] = usage[key] - limit;
  }
  same(state.overshoot, Object.keys(overshoot).length ? { ...overshoot, cycleRunId: timeline.findLast(e => e.type === 'repair_authorized').cycleRunId } : undefined);
  const report = { schemaVersion: 1, session: { runId, repository: target.repository, projectKey: target.projectKey,
    branch: target.branch, baselineCommit: target.baselineCommit, startedAt: iso(startedAt), deadline: iso(deadline),
    finishedAt: stopReason ? iso(state.updatedAt) : null, durationMs: limits.durationMs,
    elapsedMs: state.updatedAt - startedAt, terminationReason: stopReason ?? null, reconciliationRequired,
    evidence: !stopReason || active ? 'incomplete' : state.timing.unobservedMs || warnings.has('MONITORING_GAPS') ? 'gaps' : 'complete' },
    timing: clock.recorded, completedCycles: cycles.length, cycles,
    findings: { successfulPolls: polls, uniqueDiscovered: polls ? discovered.size : null, uniqueSelected: selected.size },
    repairs: { attempted: usage.attempts, rejected: outcomes.repair.rejected ?? 0, failed: outcomes.repair.failed ?? 0,
      candidates: outcomes.repair.candidate ?? 0, verified: outcomes.verification.regression_passed ?? 0 },
    usage: { tokens: usage.tokens, estimatedUsdMicros: usage.usdMicros, subscriptionCoveredUsdMicros: covered },
    budgets: { maxTokens: limits.maxTokens, maxUsdMicros: limits.maxUsdMicros, maxAttempts: limits.maxAttempts,
      lastCycleDecision: budgetDecision, overshoot },
    publications, monitoring: prs.counts, warnings: [...warnings].sort((a, b) =>
  a < b ? -1 : Number(a > b)), timeline };
  const output = JSON.stringify(report);
  check(Buffer.byteLength(output) <= 8 * 1024 * 1024 && !sensitive(output, []));
  return report;
}

export function aggregateReport({ storageDir = 'runs', runId } = {}) {
  try { return build(storageDir, runId); }
  catch { throw new Error('Invalid or unavailable overnight evidence'); }
}
