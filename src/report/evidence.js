import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { WorkflowPersistence } from '../workflow/persistence.js';
import { targetInput, planningSnapshot } from '../workflow/planning.js';
import { nightshiftSnapshot } from '../workflow/nightshift.js';
import { candidateSnapshot } from '../workflow/repair.js';
import { verificationSnapshot } from '../workflow/verification.js';
import { publicationSnapshot } from '../workflow/publishing.js';
import { publicationEvidence } from '../adapters/publishing.js';
import { sensitive } from '../workflow/repair-prompt.js';

export const hash = data => createHash('sha256').update(data).digest('hex');
export const iso = ms => new Date(ms).toISOString();
export const same = (left, right) => check(isDeepStrictEqual(left, right));
export function check(ok) {
  if (!ok) throw new Error('Invalid report evidence');
}
export function integer(value, min = 0) {
  check(Number.isSafeInteger(value) && value >= min);
  return value;
}
export function oneOf(value, allowed) {
  check(allowed.includes(value));
  return value;
}
export function time(text) {
  const ms = Date.parse(text);
  check(iso(ms) === text);
  return ms;
}

function file(path, limit) {
  const stat = fs.lstatSync(path);
  check(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077) && stat.size > 0 && stat.size <= limit);
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    check(opened.dev === stat.dev && opened.ino === stat.ino && opened.size === stat.size);
    const bytes = Buffer.alloc(stat.size);
    check(fs.readSync(fd, bytes) === stat.size);
    return bytes;
  } finally { fs.closeSync(fd); }
}
const json = path => JSON.parse(file(path, 65536).toString('utf8'));

export function session(storageDir, runId) {
  const root = resolve(storageDir);
  const store = new WorkflowPersistence(root, runId);
  check(!sensitive(runId, []) && !storageDir.split('/').includes('..'));
  // macOS exposes its system temporary directory through /var -> /private/var.
  for (let dir = root; dirname(dir) !== dir; dir = dirname(dir)) {
    if (process.platform === 'darwin' && ['/tmp', '/var'].includes(dir)) break;
    check(fs.lstatSync(dir).isDirectory());
  }
  check(fs.lstatSync(store.dir).isDirectory());
  const state = store.loadSchedule();
  const { log, ...summary } = state;
  const { config, startedAt, updatedAt, deadline, stopReason } = summary;
  const { target, limits } = config;
  same(target, targetInput({ ...target, env: { DAWNPR_MAX_CHANGED_LINES: String(target.maxChangedLines) } }));
  check(state.schemaVersion === 1 && config.execute === true && typeof config.publish === 'boolean'
    && /^[a-f0-9]{64}$/.test(config.sourceDigest) && integer(startedAt) <= integer(updatedAt)
    && integer(deadline) === startedAt + integer(limits.durationMs, 1));
  for (const value of [state.completedCycles, state.publications, state.nextDiscoveryAt, state.retryAt,
    state.failures, state.monitoring.nextPollAt]) integer(value);
  check(typeof state.monitoring.pending === 'boolean' && state.retryAt <= deadline);
  integer(limits.intervalMs, 1);
  integer(limits.maxAttempts);
  for (const value of [limits.maxUsdMicros, limits.maxTokens]) if (value !== null) integer(value);
  const summaryPath = join(store.dir, 'summary.json');
  if (stopReason !== undefined) {
    oneOf(stopReason, ['deadline', 'cancelled', 'reconciliation_required']);
    check(stopReason !== 'deadline' || updatedAt >= deadline);
    same(json(summaryPath), { ...summary, elapsedMs: updatedAt - startedAt, finishedAt: iso(updatedAt),
      status: stopReason === 'deadline' ? 'completed' : stopReason });
  } else check(!fs.lstatSync(summaryPath, { throwIfNoEntry: false }));
  const bytes = file(join(store.dir, 'activity.jsonl'), 16 * 1024 * 1024);
  const prefix = bytes.subarray(0, integer(log.bytes));
  check(hash(prefix) === log.prefix && bytes.subarray(log.bytes).equals(Buffer.from(`${JSON.stringify(log.event)}\n`)));
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trimEnd().split('\n');
  check(lines.length <= 20000);
  const events = lines.map(line => {
    check(line.length <= 65536);
    const event = JSON.parse(line);
    check(JSON.stringify(event) === line && event.scheduleRunId === runId);
    return event;
  });
  check(events[0].type === 'started' && events.at(-1).timestamp === iso(updatedAt)
    && (events.at(-1).type === 'stopped') === Boolean(stopReason));
  return { root, state, events };
}

// Bound the input to the existing snapshot validators before they follow any child references.
export function readers(root, state) {
  const checked = new Map();
  let remaining = 256 * 1024 * 1024;
  function inspect(id) {
    if (checked.has(id)) return checked.get(id);
    const { dir } = new WorkflowPersistence(root, id);
    check(fs.lstatSync(dir).isDirectory() && checked.size < 2048);
    const handle = fs.opendirSync(dir);
    let count = 0, last = 0, input;
    try {
      for (let entry; (entry = handle.readSync());) {
        check(++count <= 48 && entry.isFile());
        const match = /^checkpoint-(\d{4})\.json$/.exec(entry.name);
        if (!match) continue;
        const bytes = file(join(dir, entry.name), 8 * 1024 * 1024);
        remaining -= bytes.length;
        check(remaining >= 0);
        const { checksum, ...record } = JSON.parse(bytes);
        check(hash(JSON.stringify(record)) === checksum && record.runId === id && record.checkpointNumber === Number(match[1]));
        if (input) same(record.input, input);
        input = record.input;
        last = Math.max(last, record.checkpointNumber);
      }
    } finally { handle.closeSync(); }
    check(last > 0 && last <= 48);
    for (let i = 1; i <= last; i++) check(fs.lstatSync(join(dir, `checkpoint-${String(i).padStart(4, '0')}.json`)).isFile());
    checked.set(id, input);
    return input;
  }
  const publications = new Map();
  function publication(id) {
    if (publications.has(id)) return publications.get(id);
    check(/^publish-[a-f0-9]{64}$/.test(id));
    const { repairRunId } = inspect(id);
    check(`publish-${hash(repairRunId)}` === id);
    inspect(repairRunId);
    inspect(`verify-${hash(repairRunId)}`);
    const { record } = publicationSnapshot(root, id);
    check(record.repository === state.config.target.repository);
    check(record.pullUrl === `https://github.com/${state.config.target.repository}/pull/${integer(record.pullNumber, 1)}`);
    publications.set(id, record);
    return record;
  }
  function cycle(event, active) {
    const { target, sourceDigest, publish } = state.config;
    const id = event.cycleRunId;
    const repairRunId = `repair-${hash(id)}`;
    const ids = { planningRunId: `plan-${hash(id)}`, repairRunId, verificationRunId: `verify-${hash(repairRunId)}`,
      publicationRunId: `publish-${hash(repairRunId)}` };
    const expected = { schemaVersion: 1, runId: id, target, sourceDigest, execute: true, publish, ...ids,
      schedule: { scheduleRunId: state.runId, deadline: state.deadline, monitorOnly: active.blocked } };
    same(inspect(id), expected);
    const { decision } = nightshiftSnapshot(root, id);
    same(json(join(root, id, 'cycle.json')), decision);
    let saved = decision;
    if (event.status === 'published' && decision.status === 'reconciliation_required') {
      saved = json(join(root, id, 'reconciliation.json'));
      check(decision.stages.publication.status === 'reconciliation_required');
      for (const key of ['history', 'planning', 'repair', 'verification']) same(saved.stages[key], decision.stages[key]);
    }
    for (const [key, value] of Object.entries(expected)) same(saved[key], value);
    for (const [key, value] of Object.entries(ids)) same(event[key], value);
    for (const key of ['stages', 'status', 'reasons', 'recovery']) same(event[key], saved[key]);
    const { planning, repair, verification, publication: published } = saved.stages;
    same(event.finding, saved.selectedFinding);
    same(event.finding, planning.selectedFinding ?? null);
    for (const [name, result] of Object.entries(active.stages)) same(result, decision.stages[name]);
    for (const [name, child] of Object.entries(active.children)) same(child, ids[`${name}RunId`] ?? null);
    if (repair.usage && active.raw && repair.status !== 'reconciliation_required') same(active.raw, repair.usage);
    const last = Object.values(saved.stages).filter(stage => stage.status !== 'skipped').at(-1);
    check(saved.status === (last.status === 'regression_passed' ? 'verified' : last.status));
    let findings = null;
    if (['planned', 'no_eligible_findings'].includes(planning.status)) {
      inspect(ids.planningRunId);
      const { plan, discovery } = planningSnapshot(root, ids.planningRunId, target);
      for (const key of ['status', 'analysis', 'selectedFinding', 'totalDiscovered', 'eligibleCount', 'rejectionCounts']) {
        same(plan[key], planning[key]);
      }
      for (const [key, value] of Object.entries(target)) same(plan[key], value);
      findings = discovery.findings;
      const excluded = Object.values(plan.rejectionCounts).reduce((n, count) => n + integer(count), 0);
      check(plan.totalDiscovered === findings.length && integer(plan.eligibleCount) + excluded === findings.length
        && (plan.eligibleCount > 0) === Boolean(event.finding) && (planning.status === 'planned') === Boolean(event.finding));
      same(discovery.analysis, plan.analysis);
      if (event.finding) same(findings.find(f => f.issueKey === event.finding.issueKey), event.finding);
    }
    let evidence;
    if (['candidate', 'rejected'].includes(repair.status) || (repair.status === 'failed' && repair.usage)) {
      inspect(repairRunId);
      evidence = candidateSnapshot(root, repairRunId);
      const outcome = evidence.outcome ?? evidence;
      check(active.attempt && outcome.status === repair.status && outcome.runId === repairRunId);
      for (const [key, value] of Object.entries(target)) same(outcome[key], value);
      same(outcome.selectedFinding, event.finding);
      same(outcome.analysis, planning.analysis);
      same(outcome.artifact?.sha256 ?? null, repair.patchSha256);
      same(outcome.execution.usage ?? {}, repair.usage);
    }
    if (verification.baseline || verification.candidate || ['regression_passed', 'rejected'].includes(verification.status)) {
      inspect(ids.verificationRunId);
      const verified = verificationSnapshot(root, repairRunId);
      check(verified.status === verification.status && evidence?.outcome);
      for (const key of ['baseline', 'candidate', 'reasons']) same(verified[key] ?? null, verification[key]);
      if (verified.patchSha256) {
        check(verified.patchSha256 === repair.patchSha256 && verified.baselineCommit === target.baselineCommit
          && verified.repository === target.repository);
        same(verified.selectedFinding, event.finding);
        same(verified.analysis, planning.analysis);
      }
      if (verified.status === 'regression_passed') publicationEvidence(evidence.outcome, evidence.bytes, verified);
    }
    if (published.status === 'published') {
      check(publish && verification.status === 'regression_passed');
      const record = publication(ids.publicationRunId);
      for (const key of ['commit', 'pullNumber', 'pullUrl', 'humanReviewRequired']) same(record[key], published[key]);
    }
    return { ids, findings };
  }
  return { cycle, publication };
}
