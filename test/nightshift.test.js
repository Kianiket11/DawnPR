import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { githubFixture } from '../test-support/github-publishing.js';
import { monitoringFixture, runs } from '../test-support/monitoring.js';
import { monitorPublications } from '../src/adapters/monitoring.js';
import { startNightshift, resumeNightshift } from '../src/workflow/nightshift.js';
import { FindingHistory } from '../src/workflow/history.js';
import { WorkflowPersistence } from '../src/workflow/persistence.js';
import { main } from '../scripts/nightshift.js';
import { main as overnightCli } from '../scripts/overnight.js';
import { aggregateReport } from '../src/report/aggregate.js';
import { main as reportCli } from '../scripts/report.js';
import { renderReport } from '../src/report/render.js';
import { ruleDescription } from '../src/workflow/planner.js';
import { createHash } from 'node:crypto';
import { startOvernight, resumeOvernight } from '../src/workflow/overnight.js';

const repository = 'Kianiket11/DawnPR-Sandbox';
const projectKey = 'Kianiket11_DawnPR-Sandbox';
const file = 'src/logic.js';
const issue = { key: 'example', rule: 'javascript:S3923', component: `${projectKey}:${file}`, line: 1,
  type: 'BUG', status: 'OPEN', severity: 'MAJOR', message: 'provider-diagnostic' };
const passing = { tests: 2, passed: 2, failed: 0, skipped: 0, todo: 0, cancelled: 0, exitCode: 0, suite: 'a'.repeat(64) };
const success = { success: true, exitCode: 0, exitClassification: 'success', durationMs: 10,
  finalResponse: 'raw-response', usage: { total_tokens: 42, estimated_usd_micros: 900, raw: 'private-content' } };

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'dawnpr-nightshift-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const storageDir = join(root, 'runs');
  fs.mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', ...args], { cwd: repo, encoding: 'utf8', env: {
      PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: ''
    } }).trim();
  git('init', '-q', '--template=');
  git('remote', 'add', 'origin', `https://github.com/${repository}.git`);
  fs.writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {} } }));
  fs.writeFileSync(join(repo, file), 'export const example = ok => ok ? 1 : 1;\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  const baselineCommit = git('rev-parse', 'HEAD');
  const edit = dir => fs.writeFileSync(join(dir, file), 'export const example = ok => 1;\n');
  edit(repo);
  git('add', file);
  const server = githubFixture(repository, baselineCommit, git('rev-parse', `:${file}`), git('write-tree'));
  git('restore', '--staged', '--worktree', file);
  const issues = [issue];
  const calls = { repair: 0, regression: 0, sonar: 0 };
  const env = { GITHUB_TOKEN: 'private-github-value', SONARQUBE_TOKEN: 'private-sonar-value' };
  const options = { repo, repository, projectKey, branch: 'main', baselineCommit, storageDir, runId: 'parent',
    execute: true, publish: true, env,
    fetchImpl(url, init) {
      if (url.pathname.startsWith('/repos/')) return server.fetchImpl(url, init);
      calls.sonar++;
      if (url.pathname === '/api/issues/search') return Response.json({ issues,
        paging: { pageSize: 100, pageIndex: 1, total: issues.length } });
      if (url.pathname === '/api/project_analyses/search') return Response.json({ analyses: [
        { key: 'analysis', revision: baselineCommit, date: '2026-01-01T00:00:00Z' }] });
      return Response.json({ projectStatus: { status: 'OK', conditions: [] } });
    },
    async tirion({ workspace }) { calls.repair++; edit(workspace); return success; },
    async executor() { calls.regression++; return passing; }
  };
  const dir = join(storageDir, options.runId);
  const args = ['--repo', repo, '--repository', repository, '--project', projectKey, '--branch', 'main',
    '--baseline', baselineCommit, '--json'];
  return { options, calls, server, issues, dir, args };
}

test('full cycle publishes once, saves sanitized evidence, and excludes the repair next time', async t => {
  const { options, calls, server, dir } = fixture(t);
  const result = await startNightshift(options);
  assert.equal(result.status, 'published', JSON.stringify(result.stages));
  assert.equal(result.stages.repair.estimatedUsdMicros, 900);
  assert.equal(result.stages.repair.usage.total_tokens, 42);
  assert.equal(result.stages.verification.candidate.passed, 2);
  assert.equal(result.stages.publication.pullNumber, 7);
  assert.equal(calls.repair, 1);
  assert.equal(calls.regression, 2);
  assert.equal(server.writes.length, 6);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, 'cycle.json'))), result);
  const before = server.calls.length;
  assert.deepEqual(await resumeNightshift(options), result);
  assert.equal(server.calls.length, before);
  for (const path of fs.readdirSync(options.storageDir, { recursive: true }).filter(name => name.endsWith('.json'))) {
    assert.doesNotMatch(fs.readFileSync(join(options.storageDir, path), 'utf8'),
      /private-github|private-sonar|raw-response|private-content|provider-diagnostic|Address exactly one finding/);
  }
  const next = await startNightshift({ ...options, runId: 'next' });
  assert.equal(next.status, 'no_eligible_findings');
  assert.equal(calls.repair, 1);
  assert.equal(server.writes.length, 6);
});

test('native resume closes every child-to-parent checkpoint gap without repeating work', async t => {
  const { options, calls, server, dir } = fixture(t);
  const original = WorkflowPersistence.prototype.saveCheckpoint;
  let stop;
  t.mock.method(WorkflowPersistence.prototype, 'saveCheckpoint', function (snapshot, ...args) {
    if (this.runId === options.runId && snapshot.completedNodeIds.includes(stop)) throw new Error('disk interrupted');
    return original.call(this, snapshot, ...args);
  });
  for (const stage of ['planning', 'repair', 'verification', 'publication']) {
    stop = stage;
    await assert.rejects(stage === 'planning' ? startNightshift(options) : resumeNightshift(options));
    assert.equal(fs.existsSync(join(dir, 'cycle.json')), false);
  }
  stop = null;
  const before = server.calls.length;
  const result = await resumeNightshift(options);
  assert.equal(result.status, 'published');
  assert.deepEqual(result.recovery.reused, ['planning', 'repair', 'verification', 'publication']);
  assert.equal(server.calls.length, before);
  assert.equal(server.writes.length, 6);
  assert.equal(calls.repair, 1);
  assert.equal(calls.regression, 2);
  assert.deepEqual(await resumeNightshift(options), result);
});

test('parent lock excludes concurrent recovery and a competing reservation cannot switch the repair', async t => {
  const { options, calls, server, issues } = fixture(t);
  issues.push({ ...issue, key: 'other' });
  let conflict;
  const result = await startNightshift({ ...options, async onCheckpointPublished({ nextNodeIds }) {
    if (nextNodeIds[0] !== 'repair') return;
    try { await resumeNightshift(options); } catch (error) { conflict = error.code; }
    const history = new FindingHistory(options.storageDir);
    const findings = [{ ...issue, issueKey: issue.key, filePath: file, projectKey, branch: 'main' }];
    history.plan(options, { findings }, new Map([[file, 1]]), { reserve: { repairRunId: 'rival', attemptId: 'other' } });
  } });
  assert.equal(conflict, 'DAWNPR_RECOVERY_CONFLICT');
  assert.equal(result.status, 'failed');
  assert.deepEqual(result.reasons, ['REPAIR_NOT_AUTHORIZED']);
  assert.equal(calls.repair, 0);
  assert.equal(server.writes.length, 0);
  assert.equal(new FindingHistory(options.storageDir).get(result.repairRunId), undefined);
});

test('empty discovery, stale baseline and cancellation stop before repair', async t => {
  const { options, calls, server, issues } = fixture(t);
  issues.length = 0;
  assert.equal((await startNightshift(options)).status, 'no_eligible_findings');
  server.base = 'f'.repeat(40);
  assert.equal((await startNightshift({ ...options, runId: 'stale' })).status, 'failed');
  const aborted = await startNightshift({ ...options, runId: 'cancel', signal: AbortSignal.abort('private-reason') });
  assert.deepEqual(aborted.reasons, ['CANCELLED']);
  assert.equal(calls.repair, 0);
  assert.equal(server.writes.length, 0);
});

test('repair rejection, confirmed failure and uncertain termination never enter verification', async t => {
  for (const [status, outcome] of [['rejected', success], ['failed', { success: false, reason: 'not_found',
    workspaceMayHaveChanged: false, durationMs: 3 }], ['reconciliation_required', null]]) {
    const { options, calls, server } = fixture(t);
    let invoked = 0;
    const result = await startNightshift({ ...options, tirion: async ({ workspace }) => {
      invoked++;
      if (!outcome) t.after(() => fs.rmSync(dirname(workspace), { recursive: true, force: true }));
      return outcome;
    } });
    assert.equal(result.status, status);
    assert.deepEqual(await resumeNightshift(options), result);
    assert.equal(invoked, 1);
    assert.equal(calls.regression, 0);
    assert.equal(server.writes.length, 0);
  }
});

test('failed regression blocks publication', async t => {
  const { options, server } = fixture(t);
  let runs = 0;
  const result = await startNightshift({ ...options, executor: async () => ++runs === 1 ? passing
    : { ...passing, failed: 1, passed: 1, exitCode: 1 } });
  assert.equal(result.status, 'rejected');
  assert.ok(result.reasons.includes('CANDIDATE_REGRESSION'));
  assert.equal(server.writes.length, 0);
});

test('ambiguous GitHub write reconciles with GETs only and preserves the original decision', async t => {
  const { options, dir, server, calls } = fixture(t);
  server.lose = '/pulls';
  server.before = ({ method }) => server.pulls.length && method === 'GET' ? new Response('', { status: 503 }) : undefined;
  const first = await startNightshift(options);
  assert.equal(first.status, 'reconciliation_required');
  assert.equal(server.writes.length, 6);
  const before = server.calls.length;
  assert.deepEqual(await resumeNightshift(options), first);
  server.before = undefined;
  const confirmed = await resumeNightshift(options);
  assert.equal(confirmed.status, 'published');
  assert.equal(confirmed.stages.publication.pullNumber, 7);
  assert.equal(calls.repair, 1);
  assert.equal(calls.regression, 2);
  assert.ok(server.calls.length > before);
  assert.ok(server.calls.slice(before).every(call => call.method === 'GET'));
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, 'cycle.json'))), first);
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, 'reconciliation.json'))), confirmed);
  assert.deepEqual(await resumeNightshift(options), confirmed);
});

test('nightshift entry point refuses execution without authorization before opening storage', t => {
  const { options } = fixture(t);
  const script = fileURLToPath(new URL('../scripts/nightshift.js', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--publish'], { cwd: options.repo, encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage: npm run nightshift/);
  assert.equal(fs.existsSync(join(options.repo, 'runs')), false);
});

test('CLI requires execution and separate publication authorization, never widens resume permissions', async t => {
  const { options, args, calls, server } = fixture(t);
  const logs = [];
  const cli = (argv, env = options.env) => main(argv, { ...options, env,
    output: { log: value => logs.push(value), error: value => logs.push(value) } });
  assert.equal(await cli(args), 2);
  assert.equal(await cli([...args, '--publish']), 2);
  assert.equal(await cli([...args, '--execute', '--publish'], {}), 2);
  assert.equal(await cli([...args, '--token', 'private-value']), 2);
  assert.equal(await cli([...args, '--execute', '--repository', 'elsewhere/project']), 1);
  assert.equal(calls.repair, 0);
  assert.equal(await cli([...args, '--execute']), 0);
  const verified = JSON.parse(logs.at(-1));
  assert.equal(verified.status, 'verified');
  const resume = ['--repo', options.repo, '--resume', verified.runId, '--execute'];
  assert.equal(await cli([...resume, '--publish']), 1);
  assert.equal(await cli([...resume, '--baseline', 'f'.repeat(40)]), 1);
  assert.equal(await cli(resume), 0);
  assert.equal(server.writes.length, 0);
  assert.equal(calls.repair, 1);
  assert.equal(calls.regression, 2);
  assert.doesNotMatch(logs.join(' '), /private-|provider-diagnostic|raw-response/);
});

test('missing verification evidence after parent interruption cannot trigger another suite or publication', async t => {
  const { options, calls, server } = fixture(t);
  const original = WorkflowPersistence.prototype.saveCheckpoint;
  let verificationRunId;
  const mock = t.mock.method(WorkflowPersistence.prototype, 'saveCheckpoint', function (snapshot, context, input) {
    if (this.runId === options.runId && snapshot.completedNodeIds.includes('verification')) {
      verificationRunId = input.verificationRunId;
      throw new Error('interrupted');
    }
    return original.call(this, snapshot, context, input);
  });
  await assert.rejects(startNightshift(options));
  mock.mock.restore();
  fs.unlinkSync(join(options.storageDir, verificationRunId, 'verification.json'));
  assert.equal((await resumeNightshift(options)).status, 'reconciliation_required');
  assert.equal(calls.regression, 2);
  assert.equal(server.writes.length, 0);
});

// Simulated time only. Every discovery still runs through Omega and the offline provider doubles.
function overnight(t, overrides = {}) {
  const setup = fixture(t);
  const startedAt = Date.parse('2026-01-01T00:00:00Z');
  let time = startedAt;
  const waits = [];
  const advance = ms => { time += ms; };
  const options = { ...setup.options, publish: false, durationMs: 3600000, intervalMs: 900000, maxAttempts: 3,
    now: () => time, sleep: async ms => { waits.push(ms); advance(ms); }, ...overrides };
  const log = join(setup.dir, 'activity.jsonl');
  const events = () => fs.readFileSync(log, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const cycles = () => events().filter(event => event.type === 'cycle_completed');
  return { ...setup, options, startedAt, advance, waits, events, cycles, log };
}

test('overnight: sequential attempts then genuine read-only monitoring until the absolute deadline', async t => {
  const { options, calls, issues, events, cycles, waits, dir, log } = overnight(t, { maxAttempts: 2 });
  issues.push({ ...issue, key: 'second' }, { ...issue, key: 'third' });
  const result = await startOvernight(options);
  assert.equal(result.status, 'completed');
  assert.equal(result.elapsedMs, 3600000);
  assert.deepEqual(waits, [900000, 900000, 900000, 900000]);
  assert.equal(result.completedCycles, 4);
  assert.deepEqual(result.usage, { attempts: 2, usdMicros: 1800, tokens: 84 });
  assert.deepEqual(cycles().map(c => c.status), ['verified', 'verified', 'planned', 'planned']);
  assert.deepEqual(cycles().map(c => c.stages.planning.eligibleCount), [3, 2, 1, 1]);
  assert.ok(cycles().every(c => c.stages.planning.totalDiscovered === 3));
  assert.equal(calls.repair, 2);
  assert.equal(calls.regression, 4);
  assert.equal(calls.sonar, 40);
  assert.equal(events().at(-1).reason, 'deadline');
  assert.equal(events().filter(event => event.stage === 'planning' && event.childRunId).length, 4);
  assert.equal(cycles().at(-1).budgetDecision, 'ATTEMPT_LIMIT');
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, 'summary.json'))), result);
  const before = fs.readFileSync(log, 'utf8');
  assert.doesNotMatch(before, /private-|raw-response|provider-diagnostic|Address exactly one finding/);
  assert.deepEqual(await resumeOvernight(options), result);
  assert.equal(fs.readFileSync(log, 'utf8'), before);
});

test('overnight: failed invocations consume budget, report overshoot and suspend on missing usage', async t => {
  for (const [usage, limits, decision] of [
    [success.usage, { maxUsdMicros: 800, maxTokens: 40 }, 'SPENDING_LIMIT'],
    [success.usage, { maxTokens: 42 }, 'TOKEN_LIMIT'],
    [{ total_tokens: 8 }, { maxUsdMicros: 100 }, 'UNKNOWN_COST'],
    [{ estimated_usd_micros: 7 }, { maxTokens: 100 }, 'UNKNOWN_TOKENS']
  ]) {
    const { options, issues, cycles } = overnight(t, { ...limits, durationMs: 1800000 });
    issues.push({ ...issue, key: 'second' });
    let calls = 0;
    const result = await startOvernight({ ...options, tirion: async () => {
      calls++;
      return { success: false, reason: 'not_found', durationMs: 1, workspaceMayHaveChanged: false, usage };
    } });
    assert.equal(calls, 1);
    assert.equal(result.usage.attempts, 1);
    assert.equal(result.usage.usdMicros, usage.estimated_usd_micros ?? null);
    assert.equal(result.usage.tokens, usage.total_tokens ?? null);
    assert.deepEqual(cycles().map(c => c.status), ['failed', 'planned']);
    assert.equal(cycles()[1].budgetDecision, decision);
    if (limits.maxUsdMicros === 800) {
      assert.deepEqual(cycles()[0].overshoot, { usdMicros: 100, tokens: 2 });
      assert.equal(result.overshoot.usdMicros, 100);
    }
  }
});

test('overnight: exhausted findings keep polling; rate limits delay subsequent discovery', async t => {
  const { options, calls, server, waits, issues, cycles, events } = overnight(t, { intervalMs: 10000, durationMs: 75000 });
  issues.length = 0;
  server.before = () => {
    server.before = undefined;
    return new Response('private-diagnostic', { status: 429, headers: { 'retry-after': '50' } });
  };
  const result = await startOvernight(options);
  assert.deepEqual(waits, [50000, 10000, 10000, 5000]);
  assert.equal(events().filter(event => event.type === 'rate_limit').length, 1);
  assert.equal(cycles()[0].backoffMs, 20000);
  assert.deepEqual(cycles().slice(1).map(event => event.status), Array(3).fill('no_eligible_findings'));
  assert.equal(calls.sonar, 12);
  assert.equal(result.usage.attempts, 0);
  assert.equal(calls.repair, 0);
});

test('overnight: exclusive ownership and abort during idle stop cleanly without another discovery', async t => {
  const controller = new AbortController();
  const { options, calls, events } = overnight(t, { signal: controller.signal, maxAttempts: 0 });
  options.sleep = async () => {
    await assert.rejects(resumeOvernight(options), { code: 'DAWNPR_RECOVERY_CONFLICT' });
    controller.abort('private-cancellation');
    throw new Error('private-abort');
  };
  const result = await startOvernight(options);
  assert.equal(result.stopReason, 'cancelled');
  assert.equal(calls.repair, 0);
  assert.equal(calls.sonar, 4);
  assert.equal(events().at(-1).type, 'stopped');
  assert.doesNotMatch(JSON.stringify(events()), /private-/);
});

test('overnight: restart preserves deadline, idle cursor, budget and a partially appended activity line', async t => {
  const { options, startedAt, log, advance, waits, calls, issues, events } = overnight(t, { maxAttempts: 1 });
  issues.push({ ...issue, key: 'later' });
  await assert.rejects(startOvernight({ ...options, sleep: async () => { throw new Error('interrupt'); } }), /interrupt/);
  const before = fs.readFileSync(log);
  fs.truncateSync(log, before.length - 10);
  advance(600000);
  await assert.rejects(resumeOvernight({ ...options, durationMs: 7200000 }));
  await assert.rejects(resumeOvernight({ ...options, maxAttempts: 3 }));
  await assert.rejects(resumeOvernight({ ...options, publish: true }));
  const result = await resumeOvernight(options);
  assert.equal(result.startedAt, startedAt);
  assert.equal(result.deadline, startedAt + 3600000);
  assert.equal(result.usage.attempts, 1);
  assert.equal(result.usage.tokens, 42);
  assert.equal(calls.repair, 1);
  assert.deepEqual(waits, [300000, 900000, 900000, 900000]);
  assert.ok(fs.readFileSync(log).subarray(0, before.length).equals(before));
  assert.equal(events().filter(event => event.type === 'resumed').length, 1);
  fs.appendFileSync(log, 'corrupt');
  await assert.rejects(resumeOvernight(options));
});

test('overnight: resume interrupted Omega child without repeating or charging the same invocation twice', async t => {
  const { options, calls, cycles, server, dir } = overnight(t, { publish: true, durationMs: 1800000 });
  const original = WorkflowPersistence.prototype.saveCheckpoint;
  const mock = t.mock.method(WorkflowPersistence.prototype, 'saveCheckpoint', function (snapshot, ...args) {
    if (this.runId.startsWith('cycle-') && snapshot.completedNodeIds.includes('repair')) throw new Error('interrupt');
    return original.call(this, snapshot, ...args);
  });
  await assert.rejects(startOvernight(options));
  mock.mock.restore();
  const state = JSON.parse(fs.readFileSync(join(dir, 'schedule.json')));
  assert.equal(state.usage.attempts, 1);
  assert.equal(state.active.usage.total_tokens, 42);
  await assert.rejects(resumeNightshift({ ...options, runId: state.active.runId }));
  const result = await resumeOvernight(options);
  assert.deepEqual(result.usage, { attempts: 1, usdMicros: 900, tokens: 42 });
  assert.equal(result.publications, 1);
  assert.deepEqual(cycles()[0].recovery.reused, ['repair']);
  assert.equal(calls.repair, 1);
  assert.equal(calls.regression, 2);
  assert.equal(server.writes.length, 6);
  assert.equal(cycles()[1].status, 'no_eligible_findings');
});

test('overnight: recover the completed cycle after the deadline without launching more work', async t => {
  const { options, advance, calls, server, cycles } = overnight(t);
  const original = WorkflowPersistence.prototype.saveSchedule;
  const mock = t.mock.method(WorkflowPersistence.prototype, 'saveSchedule', function (state) {
    if (state.log.event.type === 'cycle_completed') throw new Error('interrupted before schedule commit');
    return original.call(this, state);
  });
  await assert.rejects(startOvernight(options), /interrupted before schedule commit/);
  mock.mock.restore();
  advance(options.durationMs + 1000);
  const requests = server.calls.length;
  const result = await resumeOvernight(options);
  assert.equal(result.elapsedMs, options.durationMs + 1000);
  assert.equal(result.stopReason, 'deadline');
  assert.equal(result.completedCycles, 1);
  assert.equal(cycles().length, 1);
  assert.equal(result.usage.attempts, 1);
  assert.equal(server.calls.length, requests);
  assert.equal(calls.regression, 2);
  assert.equal(calls.repair, 1);
});

test('overnight: unreadable active child requires reconciliation instead of replacement', async t => {
  const { options, calls } = overnight(t);
  const mock = t.mock.method(WorkflowPersistence.prototype, 'saveCheckpoint', () => { throw new Error('interruption'); });
  await assert.rejects(startOvernight(options));
  mock.mock.restore();
  const result = await resumeOvernight(options);
  assert.equal(result.status, 'reconciliation_required');
  assert.ok(result.active.runId);
  assert.equal(result.completedCycles, 0);
  assert.equal(calls.repair, 0);
});

test('overnight: deadline during discovery prevents new repairs, ambiguity stops the schedule', async t => {
  const { options, advance, calls } = overnight(t);
  const fetch = options.fetchImpl;
  let reads = 0;
  const result = await startOvernight({ ...options, fetchImpl(url, init) {
    const response = fetch(url, init);
    if (++reads === 6) advance(options.durationMs);
    return response;
  } });
  assert.equal(calls.repair, 0);
  assert.equal(result.stopReason, 'deadline');
  const second = overnight(t);
  const stopped = await startOvernight({ ...second.options, tirion: async ({ workspace }) => {
    t.after(() => fs.rmSync(dirname(workspace), { recursive: true, force: true }));
    throw new Error('private-diagnostic');
  } });
  assert.equal(stopped.status, 'reconciliation_required');
  assert.equal(stopped.usage.attempts, 1);
  assert.equal(stopped.usage.usdMicros, null);
  assert.equal(second.waits.length, 0);
  assert.equal(second.server.writes.length, 0);
});

test('overnight CLI guards permissions, parses units and resumes without widening limits', async t => {
  const { options, args } = overnight(t);
  const logs = [];
  const cli = (argv, env = options.env) => overnightCli(argv, { ...options, env,
    output: { log: text => logs.push(text), error: text => logs.push(text) } });
  assert.equal(await cli(args), 2);
  assert.equal(await cli([...args, '--execute', '--publish'], {}), 2);
  assert.equal(await cli([...args, '--execute', '--interval', '0']), 2);
  assert.equal(await cli([...args, '--execute', '--max-tokens', '10m']), 2);
  assert.equal(await cli([...args, '--execute', '--max-attempts', '0', '--duration', '1m', '--interval', '60',
    '--max-usd-micros', '200', '--max-tokens', '42']), 0);
  const result = JSON.parse(logs.at(-1));
  assert.equal(result.elapsedMs, 60000);
  const resume = ['--repo', options.repo, '--resume', result.runId, '--execute'];
  assert.equal(await cli([...resume, '--publish']), 1);
  assert.equal(await cli(resume), 0);
  assert.doesNotMatch(logs.join(' '), /private-/);
  const script = fileURLToPath(new URL('../scripts/overnight.js', import.meta.url));
  assert.equal(spawnSync(process.execPath, [script, '--publish'], { cwd: options.repo }).status, 2);
});

test('monitoring: new publication and subsequent exhausted cycles use pinned GETs only', async t => {
  const setup = overnight(t, { publish: true, maxAttempts: 1, durationMs: 1800000 });
  const { options, calls, events, server, log, dir } = setup;
  const monitor = monitoringFixture(setup);
  const result = await startOvernight(options);
  assert.equal(calls.repair, 1);
  assert.equal(server.writes.length, 6);
  assert.equal(result.outcomes.cycles.no_eligible_findings, 1);
  assert.equal(result.monitoring.observations, 2);
  assert.deepEqual(result.monitoring.github, { passed: 2 });
  assert.deepEqual(result.monitoring.sonar, { passed: 2 });
  const [latest] = result.monitoring.latest;
  assert.equal(latest.expectedCommit, server.head);
  assert.equal(latest.intervalMs, options.intervalMs);
  assert.equal(latest.github.workflows[0].runId, 17);
  assert.equal(latest.sonar.gateStatus, 'OK');
  assert.equal(latest.mainResolution, 'unverified');
  assert.equal(events().filter(e => e.type === 'pr_observed').length, 2);
  assert.deepEqual(monitor.calls.map(c => c.kind), ['pr', 'github', 'sonar', 'pr', 'github', 'sonar']);
  for (const { url, init, kind } of monitor.calls) {
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, `Bearer ${kind === 'sonar' ? options.env.SONARQUBE_TOKEN : options.env.GITHUB_TOKEN}`);
    if (kind === 'github') assert.equal(url.searchParams.get('head_sha'), server.head);
    if (kind === 'sonar') assert.deepEqual(Object.fromEntries(url.searchParams), { projectKey, pullRequest: '7' });
  }
  for (const path of [log, join(dir, 'schedule.json'), join(dir, 'summary.json')]) {
    assert.doesNotMatch(fs.readFileSync(path, 'utf8'), /private-|Bearer|authorization|provider-diagnostic|raw-response/);
    assert.equal(fs.statSync(path).mode & 0o077, 0);
  }
});

async function historical(t, overrides = {}) {
  const setup = overnight(t, { maxAttempts: 0, ...overrides });
  const result = await startNightshift({ ...setup.options, runId: 'prior', publish: true });
  assert.equal(result.status, 'published');
  setup.issues.push({ ...issue, key: 'other' });
  const monitor = monitoringFixture(setup);
  const { options } = setup;
  async function observe() {
    const observed = [];
    const sweep = await monitorPublications({ ...options, deadline: options.now() + 60000,
      limited: () => false, alreadyObserved: () => false, onObservation: item => observed.push(item) });
    assert.equal(sweep.targets, 1);
    return observed[0];
  }
  return { ...setup, ...monitor, observe, publication: result.publicationRunId };
}

test('monitoring: historical publication requires intact evidence and exact PR identity', async t => {
  const { options, observe, overrides, calls, publication, server } = await historical(t);
  for (const merged of [false, true]) {
    overrides.pr = ({ pr }) => Response.json({ ...pr, state: 'closed', merged });
    assert.equal((await observe()).pr.state, merged ? 'merged' : 'closed');
  }
  const before = calls.length;
  for (const change of [pr => ({ number: 8 }), pr => ({ base: { ...pr.base, repo: { full_name: 'elsewhere/project' } } }),
    pr => ({ head: { ...pr.head, ref: 'main' } }), pr => ({ head: { ...pr.head, sha: 'a'.repeat(40) } })]) {
    overrides.pr = ({ pr }) => Response.json({ ...pr, ...change(pr) });
    const result = await observe();
    assert.equal(result.github.status, 'stale');
    assert.equal(result.sonar.status, 'stale');
  }
  assert.equal(calls.length, before + 4);
  const sweep = await monitorPublications({ ...options, deadline: options.now(), limited: () => false, alreadyObserved: () => false });
  assert.deepEqual(sweep.gaps, { DEADLINE: 1 });
  fs.writeFileSync(join(options.storageDir, publication, 'publication.json'), '{}');
  assert.equal(await observe(), undefined);
  assert.equal(calls.length, before + 4);
  assert.equal(server.writes.length, 6);
});

test('monitoring: Actions reruns and concurrent workflows are deterministic and revision-bound', async t => {
  const { overrides, observe } = await historical(t);
  for (const reverse of [false, true]) {
    overrides.github = ({ run }) => {
      const list = [{ ...run, conclusion: 'failure' }, { ...run, run_attempt: 2 },
        { ...run, workflow_id: 1, id: 81, conclusion: 'cancelled' }, { ...run, run_number: 2, id: 3, conclusion: 'failure' }];
      return runs(...(reverse ? list.reverse() : list));
    };
    const { github } = await observe();
    assert.equal(github.status, 'cancelled');
    assert.deepEqual(github.workflows.map(w => [w.workflowId, w.attempt, w.status]), [[1, 1, 'cancelled'], [2, 2, 'passed']]);
  }
  for (const [fields, status] of [[{ conclusion: 'failure' }, 'failed'], [{ status: 'queued', conclusion: null }, 'pending'],
    [{ head_sha: 'e'.repeat(40) }, 'stale'], [{ pull_requests: [{ number: 87 }] }, 'unverified'],
    [{ conclusion: 'private-diagnostic' }, 'unverified'], [{ run_attempt: 0 }, 'unverified']]) {
    overrides.github = ({ run }) => runs({ ...run, ...fields });
    assert.equal((await observe()).github.status, status);
  }
  overrides.github = () => runs();
  assert.equal((await observe()).github.status, 'pending');
  overrides.github = () => Response.json({ total_count: 101, workflow_runs: [] });
  assert.equal((await observe()).github.status, 'unverified');
  overrides.github = ({ run }) => runs(run, run);
  assert.equal((await observe()).github.reason, 'DUPLICATE_RUN');
  overrides.github = ({ run }) => runs(...Array.from({ length: 9 }, (_, i) => ({ ...run, workflow_id: i + 1 })));
  assert.equal((await observe()).github.reason, 'WORKFLOW_LIMIT');

  overrides.github = ({ run }) =>
    runs({ ...run, path: '.github/workflows/unrelated.yml' });

  assert.equal((await observe()).github.status, 'unverified');

  overrides.github = ({ run }) =>
    runs({ ...run, path: undefined });

  assert.equal((await observe()).github.status, 'unverified');

  overrides.github = ({ run }) => runs(
    { ...run, conclusion: 'failure' },
    {
      ...run,
      workflow_id: 99,
      path: '.github/workflows/unrelated.yml'
    }
  );

  assert.equal((await observe()).github.status, 'failed');
});

test('monitoring: PR gate needs its own revision and transport errors are not failed checks', async t => {
  const { overrides, observe } = await historical(t);
  for (const [fields, status] of [[{ status: 'ERROR' }, 'failed'], [{ revision: undefined }, 'unverified'],
    [{ revision: 'b'.repeat(40) }, 'stale'], [{ projectKey: 'other' }, 'stale'], [{ pullRequest: '9' }, 'stale'],
    [{ status: 'NONE' }, 'unverified'], [{ status: 'other' }, 'unverified']]) {
    overrides.sonar = ({ gate }) => Response.json({ projectStatus: { ...gate, ...fields } });
    const result = await observe();
    assert.equal(result.sonar.status, status);
    assert.equal(result.github.status, 'passed');
  }
  overrides.github = () => { throw new Error('private-transport'); };
  overrides.sonar = () => new Response('private-body', { status: 404 });
  const result = await observe();
  assert.deepEqual(result.github, { status: 'unavailable', reason: 'TRANSPORT' });
  assert.deepEqual(result.sonar, { status: 'unavailable', reason: 'NOT_FOUND' });
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  overrides.github = () => new Response('private-diagnostic', { status: 503 });
  overrides.sonar = ({ gate }) => Response.json({ projectStatus: { ...gate, revision: null } });
  const retry = await observe();
  assert.equal(retry.github.status, 'unavailable');
  assert.equal(retry.sonar.status, 'unverified');
  assert.equal(retry.sonar.gateStatus, 'OK');
});

test('monitoring: historical PRs continue after budget exhaustion, honoring both provider retry bounds', async t => {
  const { options, calls, events, overrides, server, waits, startedAt } = await historical(t,
    { intervalMs: 60000, durationMs: 150000 });
  overrides.github = () => {
    delete overrides.github;
    return new Response('private-body', { status: 429, headers: { 'Retry-After': '90',
      'X-RateLimit-Reset': String(startedAt / 1000 + 120) } });
  };
  const result = await startOvernight(options);
  assert.deepEqual(waits, [120000, 30000]);
  assert.equal(result.usage.attempts, 0);
  assert.equal(result.publications, 0);
  assert.equal(server.writes.length, 6);
  assert.deepEqual(result.monitoring.github, { rate_limited: 1, passed: 1 });
  assert.deepEqual(calls.map(c => c.kind), ['pr', 'github', 'pr', 'github', 'sonar']);
  assert.equal(events().filter(e => e.type === 'rate_limit').length, 1);
});

test('monitoring: deadline and cancellation stop reads between providers', async t => {
  const setup = await historical(t);
  for (const abort of [false, true]) {
    const controller = new AbortController();
    setup.overrides.pr = ({ pr }) => {
      if (abort) controller.abort('private-abort');
      else setup.advance(setup.options.durationMs);
      return Response.json(pr);
    };
    const result = await startOvernight({ ...setup.options, signal: controller.signal, runId: `stop-${abort}` });
    assert.equal(result.stopReason, abort ? 'cancelled' : 'deadline');
    assert.equal(result.monitoring.latest[0].github.status, abort ? 'cancelled' : 'unavailable');
    assert.equal(result.usage.attempts, 0);
  }
  assert.deepEqual(setup.calls.map(call => call.kind), ['pr', 'pr']);
});

test('monitoring: restart preserves observations, records evidence gaps and never reopens a completed cycle', async t => {
  const { options, calls, server, events, advance } = await historical(t, { durationMs: 900000 });
  const original = WorkflowPersistence.prototype.saveSchedule;
  const mock = t.mock.method(WorkflowPersistence.prototype, 'saveSchedule', function (state) {
    if (state.log.event.type === 'monitoring_completed') throw new Error('power loss');
    return original.call(this, state);
  });
  await assert.rejects(startOvernight(options), /power loss/);
  mock.mock.restore();
  advance(300000);
  const before = server.calls.length;
  const result = await resumeOvernight(options);
  assert.equal(result.timing.restarts, 1);
  assert.equal(result.timing.unobservedMs, 300000);
  assert.equal(result.timing.downtimeMs, null);
  assert.equal(result.timing.workWindowMs, 0);
  assert.equal(result.timing.idleWindowMs, 600000);
  assert.equal(result.elapsedMs, 900000);
  assert.equal(result.completedCycles, 1);
  assert.equal(result.monitoring.observations, 1);
  assert.equal(events().filter(event => event.type === 'pr_observed').length, 1);
  assert.equal(events().find(event => event.type === 'resumed').gap.unobservedMs, 300000);
  assert.equal(calls.length, 3);
  assert.equal(server.calls.length, before);
});

test('overnight token accounting: explicit totals, fallback without cache or reasoning duplication and unknown usage', async t => {
  const partial = { input_tokens: 29664, output_tokens: 188, cached_input_tokens: 20992 };
  for (const [usage, expected] of [[partial, 29852], [{ ...partial, reasoning_tokens: 100 }, 29852],
    [{ ...partial, total_tokens: 71 }, 71], [{ ...partial, total_tokens: 0 }, 0],
    [{ input_tokens: 0, output_tokens: 0 }, 0], [undefined, null], [{ total_tokens: -1 }, null],
    [{ input_tokens: 2, output_tokens: '3' }, null], [{ input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 }, null]]) {
    const { options, cycles } = overnight(t, { durationMs: 60000, maxTokens: 30000 });
    const result = await startOvernight({ ...options, tirion: async () => ({ ...success, usage }) });
    assert.equal(result.usage.tokens, expected);
    assert.equal(cycles()[0].budgetDecision, expected === null ? 'UNKNOWN_TOKENS' : null);
    assert.equal(result.overshoot, undefined);
  }
});
test('overnight: excessive wake delay records an evidence gap without extending the deadline', async t => {
  const { options, advance, events, calls } = overnight(t, {
    durationMs: 900000,
    intervalMs: 900000,
    maxAttempts: 1
  });

  // Simulate a scheduled 15-minute wait followed by
  // an additional 10 minutes of machine suspension.
  options.sleep = async ms => {
    advance(ms + 600000);
  };

  const result = await startOvernight(options);

  assert.equal(result.stopReason, 'deadline');
  assert.equal(result.completedCycles, 1);
  assert.equal(result.elapsedMs, 1500000);
  assert.equal(result.timing.idleWindowMs, 900000);
  assert.equal(result.timing.unobservedMs, 600000);
  assert.equal(result.timing.maxWakeDelayMs, 600000);
  assert.equal(result.timing.lateWakeups, 1);
  assert.equal(result.timing.downtimeMs, null);
  assert.equal(calls.repair, 1);

  const gaps = events().filter(event => event.wakeGap);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].wakeGap.unobservedMs, 600000);
});

function evidenceDigest(root) {
  const hash = createHash('sha256');
  for (const name of fs.readdirSync(root, { recursive: true }).sort()) {
    const path = join(root, name);
    const stat = fs.lstatSync(path);
    hash.update(JSON.stringify([name, stat.mode, stat.mtimeMs]));
    if (stat.isFile()) hash.update(fs.readFileSync(path));
  }
  return hash.digest('hex');
}

function renderOvernight({ storageDir, runId }) {
  const reportsDir = join(dirname(storageDir), 'reports');
  const before = evidenceDigest(storageDir);
  const expected = aggregateReport({ storageDir, runId });
  const output = { log() {}, error: message => assert.fail(message) };
  assert.equal(reportCli(['--run-id', runId, '--html'], { storageDir, reportsDir, output }), 0);
  const dir = join(reportsDir, runId);
  const report = JSON.parse(fs.readFileSync(join(dir, 'report.json'), 'utf8'));
  const html = fs.readFileSync(join(dir, 'morning-report.html'), 'utf8');
  const template = fs.readFileSync(new URL('../templates/morning-report.html', import.meta.url), 'utf8');
  assert.deepEqual(report, expected);
  assert.equal(html, renderReport(report, template, { ruleDescription }));
  assert.doesNotMatch(html, /DEMO DATA|private-|raw-response|provider-diagnostic|Needs you|awaits human review/);
  assert.equal(evidenceDigest(storageDir), before);
  return { report, html };
}

test('HTML pipeline: published PR belongs to its verified cycle, not the subsequent empty poll', async t => {
  const setup = overnight(t, { publish: true, maxAttempts: 1, durationMs: 1800000 });
  monitoringFixture(setup);
  await startOvernight(setup.options);
  const { report, html } = renderOvernight(setup.options);
  assert.equal(report.publications[0].publicationRunId, report.cycles[0].publicationRunId);
  assert.equal(report.publications[0].observations, 2);
  assert.equal(report.cycles[1].status, 'no_eligible_findings');
  assert.equal(report.budgets.lastCycleDecision, 'ATTEMPT_LIMIT');
  assert.equal(report.usage.tokens, 42);
  assert.equal(report.usage.estimatedUsdMicros, 900);
  assert.match(html, /Total tokens<\/dt><dd>42</);
  assert.match(html, /\$0\.0009</);
  assert.match(html, /2026-01-01 05:30:00 IST/);
  assert.match(html, /2026-01-01T00:00:00.000Z/);
  assert.equal(html.match(/<article class="poster">/g).length, 1);
  assert.match(html, /<article class="poster">[\s\S]*?PR #7/);
  assert.match(html, /New PRs <b>1<\/b>/);
  assert.match(html, /Semantic review: unverified/);
  assert.match(html, /Resolution on main is unverified/);
});

test('HTML pipeline: historical monitoring never turns a selection into an attempt or a new PR', async t => {
  const { options } = await historical(t, { durationMs: 60000 });
  await startOvernight(options);
  const { report, html } = renderOvernight(options);
  assert.equal(report.findings.uniqueSelected, 1);
  assert.equal(report.repairs.attempted, 0);
  assert.equal(report.publications[0].origin, 'historical');
  assert.match(html, /New PRs <b>0<\/b>/);
  assert.match(html, /Previous bounties[\s\S]*?PR #7/);
  assert.doesNotMatch(html, /<article class="poster">/);
});

test('HTML pipeline: failed attempt has unknown usage and no associated PR', async t => {
  const { options } = overnight(t, { durationMs: 60000, tirion: async () => ({ success: false, reason: 'not_found',
    workspaceMayHaveChanged: false, durationMs: 2 }) });
  await startOvernight(options);
  const { report, html } = renderOvernight(options);
  assert.equal(report.repairs.failed, 1);
  assert.equal(report.usage.tokens, null);
  assert.match(html, /Total tokens<\/dt><dd>Unavailable/);
  assert.match(html, /No pull request from this cycle/);
  assert.doesNotMatch(html, /Review changes on GitHub/);
});

test('HTML pipeline: regenerate incomplete evidence after restart without hiding gaps or inventing repairs', async t => {
  const { options, issues, advance } = overnight(t, { durationMs: 900000 });
  issues.length = 0;
  await assert.rejects(startOvernight({ ...options, sleep: async () => { throw new Error('interrupt'); } }));
  const partial = renderOvernight(options);
  assert.equal(partial.report.session.finishedAt, null);
  assert.match(partial.html, /Not finished/);
  advance(120000);
  await resumeOvernight(options);
  const { report, html } = renderOvernight(options);
  assert.equal(report.timing.unobservedMs, 120000);
  assert.equal(report.timing.restarts, 1);
  assert.equal(report.findings.uniqueDiscovered, 0);
  assert.match(html, /2 min 00 s of 15 min 00 s was unobserved/);
  assert.match(html, /No eligible repairs found/);
  assert.doesNotMatch(html, /Not finished/);
});

test('report: verified publication and repeated polls produce deterministic read-only JSON', async t => {
  const setup = overnight(t, { publish: true, maxAttempts: 1, durationMs: 1800000 });
  const { options, server, calls } = setup;
  const monitor = monitoringFixture(setup);
  monitor.overrides.sonar = ({ gate }) => Response.json({ projectStatus: { ...gate, status: 'ERROR' } });
  await startOvernight(options);
  const before = evidenceDigest(options.storageDir);
  const counts = [calls.repair, calls.regression, server.calls.length, monitor.calls.length];
  const report = aggregateReport(options);
  assert.equal(report.completedCycles, 2);
  assert.equal(report.findings.uniqueDiscovered, 1);
  assert.equal(report.findings.uniqueSelected, 1);
  assert.equal(report.cycles[1].discovery.eligible, 0);
  assert.equal(report.cycles[0].regression.candidate.passed, 2);
  assert.equal(report.repairs.verified, 1);
  assert.equal(report.publications.length, 1);
  const [pr] = report.publications;
  assert.equal(pr.origin, 'session');
  assert.equal(pr.observations, 2);
  assert.equal(pr.latest.github.status, 'passed');
  assert.equal(pr.latest.sonar.status, 'failed');
  assert.equal(pr.mainResolution, 'unverified');
  assert.equal(pr.humanReviewRequired, true);
  const text = JSON.stringify(report);
  assert.equal(JSON.stringify(aggregateReport(options)), text);
  assert.doesNotMatch(text, /private-|raw-response|provider-diagnostic|candidate\.patch|export const|Bearer|\/Users\//);
  assert.ok(!text.includes(options.repo));
  const script = fileURLToPath(new URL('../scripts/report.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: dirname(options.storageDir), encoding: 'utf8' });
  const result = run('--run-id', options.runId, '--json');
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), text);
  assert.match(run('--run-id', options.runId).stdout, /2 cycles/);
  assert.deepEqual(counts, [calls.repair, calls.regression, server.calls.length, monitor.calls.length]);
  assert.equal(evidenceDigest(options.storageDir), before);
});

test('report: historical PR with stale head, later unavailable CI and unverified gate is not a new publication', async t => {
  const { options, overrides } = await historical(t, { durationMs: 1800000 });
  overrides.pr = ({ pr }) => {
    delete overrides.pr;
    return Response.json({ ...pr, head: { ...pr.head, sha: 'e'.repeat(40) } });
  };
  overrides.github = () => new Response('private-network', { status: 503 });
  overrides.sonar = () => Response.json({ projectStatus: { status: 'OK' } });
  await startOvernight(options);
  const report = aggregateReport(options);
  assert.equal(report.monitoring.github.stale, 1);
  assert.equal(report.publications[0].origin, 'historical');
  assert.equal(report.publications[0].latest.github.status, 'unavailable');
  assert.equal(report.publications[0].latest.sonar.status, 'unverified');
  assert.equal(report.repairs.attempted, 0);
  assert.equal(report.findings.uniqueDiscovered, 2);
});

test('report: failed and rejected attempts retain distinct costs, token fallback and unknowns', async t => {
  const { options, issues } = overnight(t, { durationMs: 1800000 });
  issues.push({ ...issue, key: 'other' });
  let count = 0;
  const usage = { input_tokens: 29664, output_tokens: 188, cached_input_tokens: 20992, reasoning_tokens: 7,
    estimated_usd_micros: 250, subscription_covered_usd_micros: 200 };
  await startOvernight({ ...options, tirion: async () => ++count === 1
    ? { success: false, reason: 'not_found', durationMs: 2, workspaceMayHaveChanged: false, usage }
    : { ...success, usage: { ...usage, total_tokens: 5 } } });
  const report = aggregateReport(options);
  assert.deepEqual(report.usage, { tokens: 29857, estimatedUsdMicros: 500, subscriptionCoveredUsdMicros: 400 });
  assert.deepEqual(report.repairs, { attempted: 2, rejected: 1, failed: 1, candidates: 0, verified: 0 });
  const other = overnight(t, { durationMs: 60000, tirion: async () => ({ ...success, usage: undefined }) });
  await startOvernight(other.options);
  const unknown = aggregateReport(other.options);
  assert.deepEqual(unknown.usage, { tokens: null, estimatedUsdMicros: null, subscriptionCoveredUsdMicros: null });
  assert.ok(unknown.warnings.includes('USAGE_UNKNOWN'));
});

test('report: interrupted, resumed and delayed sessions preserve unobserved intervals and empty discovery', async t => {
  const { options, issues, advance } = overnight(t, { durationMs: 900000 });
  issues.length = 0;
  await assert.rejects(startOvernight({ ...options, sleep: async () => { throw new Error('interrupted'); } }));
  const partial = aggregateReport(options);
  assert.equal(partial.session.evidence, 'incomplete');
  assert.equal(partial.session.finishedAt, null);
  assert.equal(partial.findings.uniqueDiscovered, 0);
  advance(100000);
  await resumeOvernight({ ...options, sleep: async ms => advance(ms + 600000) });
  const report = aggregateReport(options);
  assert.equal(report.session.evidence, 'gaps');
  assert.equal(report.timing.restarts, 1);
  assert.equal(report.timing.idleWindowMs, 800000);
  assert.equal(report.timing.unobservedMs, 700000);
  assert.equal(report.timing.lateWakeups, 1);
  assert.equal(report.timing.downtimeMs, null);
  assert.equal(report.session.elapsedMs, 1500000);
  assert.equal(report.repairs.attempted, 0);
});

test('report: cancellation, rate limits and unresolved reconciliation do not imply success', async t => {
  const cancelled = overnight(t, { signal: AbortSignal.abort('private-abort') });
  await startOvernight(cancelled.options);
  const report = aggregateReport(cancelled.options);
  assert.equal(report.session.terminationReason, 'cancelled');
  assert.equal(report.findings.uniqueDiscovered, null);
  const retry = overnight(t, { durationMs: 60000 });
  retry.server.before = () => new Response('secret', { status: 429 });
  await startOvernight(retry.options);
  assert.ok(aggregateReport(retry.options).timeline.some(e => e.type === 'rate_limit'));
  const ambiguous = overnight(t, { tirion: async ({ workspace }) => {
    t.after(() => fs.rmSync(dirname(workspace), { recursive: true, force: true }));
    return null;
  } });
  await startOvernight(ambiguous.options);
  assert.equal(aggregateReport(ambiguous.options).session.reconciliationRequired, true);
});

test('report: failed regression is independent of the candidate and spending overshoot', async t => {
  let runs = 0;
  const { options } = overnight(t, { maxUsdMicros: 100, durationMs: 60000, executor: async () => ++runs === 1
    ? passing : { ...passing, failed: 1, passed: 1, exitCode: 1 } });
  await startOvernight(options);
  const report = aggregateReport(options);
  assert.equal(report.repairs.candidates, 1);
  assert.equal(report.repairs.verified, 0);
  assert.equal(report.cycles[0].regression.candidate.failed, 1);
  assert.equal(report.cycles[0].stages.verification, 'rejected');
  assert.deepEqual(report.budgets.overshoot, { usdMicros: 800 });
  assert.equal(report.budgets.lastCycleDecision, 'SPENDING_LIMIT');
});

test('report: CLI rejects unsafe identifiers, symlinks, tampering and incomplete writes with no partial output', async t => {
  const { options, dir, log, cycles } = overnight(t, { durationMs: 60000 });
  await startOvernight(options);
  const { storageDir, runId } = options;
  const errors = [], stdout = [];
  const invalid = (...args) => {
    const code = reportCli([...args, '--json'], { storageDir, output: { log: v => stdout.push(v), error: v => errors.push(v) } });
    assert.equal(code, 1);
    assert.deepEqual(stdout, []);
    assert.doesNotMatch(errors.at(-1), /private-|Bearer|\.\.|\/Users|\/tmp/);
  };
  invalid();
  invalid('--run-id', runId, '--run-id', runId);
  invalid('--run-id', '../private-secret');
  invalid('--run-id', '/tmp/private-secret');
  fs.symlinkSync(dir, join(storageDir, 'alias'));
  invalid('--run-id', 'alias');
  const [cycle] = cycles();
  for (const path of [log, join(dir, 'summary.json'), join(dir, 'schedule.json'),
    join(storageDir, cycle.cycleRunId, 'cycle.json'), join(storageDir, cycle.planningRunId, 'checkpoint-0001.json'),
    join(storageDir, cycle.verificationRunId, 'verification.json'), join(storageDir, cycle.repairRunId, 'candidate.patch')]) {
    const original = fs.readFileSync(path);
    fs.writeFileSync(path, '{"private-diagnostic":true}');
    invalid('--run-id', runId);
    fs.writeFileSync(path, original);
    fs.renameSync(path, `${path}.original`);
    fs.symlinkSync(`${path}.original`, path);
    invalid('--run-id', runId);
    fs.unlinkSync(path);
    fs.renameSync(`${path}.original`, path);
  }
  const summary = join(dir, 'summary.json');
  const path = join(dir, 'schedule.json');
  const { checksum, ...state } = JSON.parse(fs.readFileSync(path));
  const final = JSON.parse(fs.readFileSync(summary));
  for (const change of [{ completedCycles: 100 }, { usage: { ...state.usage, tokens: -1 } },
    { config: { ...state.config, target: { ...state.config.target, baselineCommit: 'e'.repeat(40) } } }]) {
    const changed = { ...state, ...change };
    fs.writeFileSync(path, JSON.stringify({ ...changed, checksum: createHash('sha256').update(JSON.stringify(changed)).digest('hex') }));
    fs.writeFileSync(summary, JSON.stringify({ ...final, ...change }));
    invalid('--run-id', runId);
  }
});