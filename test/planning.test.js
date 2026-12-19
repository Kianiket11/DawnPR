import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchLatestAnalysis } from '../src/adapters/sonarqube.js';
import { fetchBranchRevision } from '../src/adapters/github.js';
import { startPlanning, resumePlanning } from '../src/workflow/planning.js';
import { createRepairPlan } from '../src/workflow/planner.js';
import { main } from '../scripts/plan.js';

const repository = 'Kianiket11/DawnPR-Sandbox';
const projectKey = 'Kianiket11_DawnPR-Sandbox';
const branch = 'main';
const target = { repository, projectKey, branch };
const issue = { key: 'A', rule: 'javascript:S3923', component: `${projectKey}:src/a.js`, line: 2,
  severity: 'MAJOR', type: 'BUG', status: 'OPEN', message: 'private-message', project: projectKey };
const date = '2026-01-01T01:00:00+0100';
const stale = '0'.repeat(40);
const gate = { projectStatus: { status: 'ERROR', conditions: [
  { metricKey: 'coverage', status: 'ERROR', comparator: 'LT', actualValue: '40', errorThreshold: '80' }
] } };

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Planning Test',
    '-c', 'user.email=planning@example.invalid', ...args], { cwd, encoding: 'utf8', env: {
      PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: ''
    } }).trim();
}

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'dawnpr-plan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'source');
  fs.mkdirSync(join(repo, 'src'), { recursive: true });
  git(repo, 'init', '-q', '--template=');
  git(repo, 'remote', 'add', 'origin', `https://github.com/${repository}.git`);
  fs.writeFileSync(join(repo, 'src/a.js'), 'private-source\nsecond\n');
  fs.symlinkSync('a.js', join(repo, 'src/link.js'));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'local fixture');
  const baselineCommit = git(repo, 'rev-parse', 'HEAD');
  const calls = [];
  const responses = {
    [`/repos/${repository}/branches/main`]: { name: branch, commit: { sha: baselineCommit } },
    '/api/project_analyses/search': { analyses: [{ key: 'analysis-1', revision: baselineCommit, date }] },
    '/api/issues/search': { issues: [issue], paging: { pageSize: 100, pageIndex: 1, total: 1 } },
    '/api/qualitygates/project_status': gate
  };
  const fetchImpl = (url, init) => {
    calls.push({ url, init });
    const response = responses[url.pathname];
    return Response.json(typeof response === 'function' ? response() : response);
  };
  const options = { ...target, repo, baselineCommit, fetchImpl, storageDir: join(root, 'runs'), env: {} };
  return { options, calls, responses };
}

function records(options, runId) {
  const dir = join(options.storageDir, runId);
  return fs.readdirSync(dir).map(name => JSON.parse(fs.readFileSync(join(dir, name))));
}

async function pause(options) {
  const controller = new AbortController();
  const result = await startPlanning({ ...options, drain: controller.signal, onEvent(event) {
    if (event.kind === 'workflow.step.finished') controller.abort();
  } });
  assert.equal(result.status, 'waiting');
  assert.equal(result.plan, null);
  return result;
}

test('native planning verifies committed data, preserves dirty files, excludes secrets and accepts a failing gate', async t => {
  const { options, calls, responses } = fixture(t);
  const { repo, baselineCommit } = options;
  fs.writeFileSync(join(repo, 'src/a.js'), 'dirty');
  const index = fs.readFileSync(join(repo, '.git/index'));
  const page = responses['/api/issues/search'];
  page.issues.push({ ...issue, key: 'B', component: `${projectKey}:src/link.js`, line: 1 }, { ...issue, key: 'C', line: 3 });
  page.paging.total = 3;
  const result = await startPlanning({ ...options, githubToken: 'private-github', sonarToken: 'private-sonar',
    env: { DAWNPR_MAX_CHANGED_LINES: '8' } });
  const { plan } = result;
  assert.equal(plan.status, 'planned');
  assert.equal(plan.baselineCommit, baselineCommit);
  assert.equal(plan.analysis.timestamp, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(plan.qualityGate, { status: 'ERROR', failedCount: 1 });
  assert.deepEqual(plan.allowedPaths, ['src/a.js']);
  assert.deepEqual(plan.rejectionCounts, { NOT_TRACKED_SOURCE: 1, INVALID_LINE: 1 });
  assert.equal(plan.maxChangedFiles, 1);
  assert.equal(plan.maxChangedLines, 8);
  assert.ok(Object.isFrozen(plan.selectedFinding));
  assert.equal(calls.length, 6);
  for (const { url, init } of calls) {
    assert.equal(init.headers.Authorization, url.hostname === 'api.github.com' ? 'Bearer private-github' : 'Bearer private-sonar');
    assert.equal(init.redirect, 'error');
    assert.equal(init.method, 'GET');
    if (url.pathname.includes('analyses')) assert.deepEqual(Object.fromEntries(url.searchParams), { project: projectKey, ps: '1', branch });
  }
  const saved = records(options, result.runId);
  assert.equal(saved.at(-1).workflowId, 'dawnpr-live-planning');
  assert.deepEqual(saved.at(-1).checkpoint.state.nodes.plan.content, plan);
  assert.doesNotMatch(JSON.stringify([saved, result]), /private-|Bearer|GITHUB_TOKEN/);
  assert.deepEqual(fs.readFileSync(join(repo, '.git/index')), index);
  assert.equal(fs.readFileSync(join(repo, 'src/a.js'), 'utf8'), 'dirty');
  assert.equal(git(repo, 'rev-parse', 'HEAD'), baselineCommit);
});

test('drained native checkpoint resumes only planning and rechecks remote identity', async t => {
  const { options, calls } = fixture(t);
  const { runId } = await pause(options);
  const nodes = [];
  const result = await resumePlanning({ ...options, runId, onEvent({ kind, nodeId }) {
    if (kind === 'workflow.step.started') nodes.push(nodeId);
  } });
  assert.deepEqual(nodes, ['plan']);
  assert.equal(result.plan.requiresBaselineRevalidation, true);
  assert.equal(calls.filter(({ url }) => url.pathname === '/api/issues/search').length, 1);
  assert.equal(calls.filter(({ url }) => url.pathname.includes('qualitygates')).length, 1);
  await assert.rejects(resumePlanning({ ...options, runId }), /Invalid planning checkpoint/);
});

const finding = { ...target, issueKey: 'Z', filePath: 'src/a.js', line: 2, type: 'BUG',
  status: 'OPEN', severity: 'MAJOR', rule: issue.rule, message: 'do not persist' };
function plan(findings) {
  return createRepairPlan({ ...target, baselineCommit: stale, maxChangedLines: 10 }, {
    findings, analysis: { key: 'scan', revision: stale, timestamp: date }, qualityGate: { status: 'OK', failedCount: 0 }
  }, new Map([['src/a.js', 10], ['src/B.js', 12]]));
}

test('planner excludes tracked test paths but accepts source names containing partial matches', () => {
  const blocked = ['src/__specs__/a.js', 'src/test-helpers.js', 'src/app.test.unit.js',
    'src/__TeStS__/a.js', 'src/lib/SpEcS/a.js', 'src/app_Spec_helpers.js', 'src/lib.tests.unit.js'];
  const allowed = ['src/contest.js', 'src/latest.js', 'src/inspector.js', 'src/app.js'];
  function eligible(filePath) {
    const result = createRepairPlan(target, { findings: [{ ...finding, filePath }] }, new Map([[filePath, 2]]));
    return result.selectedFinding !== null;
  }
  assert.deepEqual(blocked.filter(eligible), []);
  assert.deepEqual(allowed.filter(eligible), allowed);
});

test('pure ranking is stable across permutations: severity, code-unit path, numeric line and key', () => {
  const high = { ...finding, filePath: 'src/B.js', severity: 'CRITICAL' };
  const findings = [finding, { ...high, issueKey: 'Y', line: 10 }, { ...high, issueKey: 'X', filePath: 'src/a.js' },
    { ...high, issueKey: 'C' }, { ...high, issueKey: 'A' }];
  const selected = plan(findings);
  assert.deepEqual(plan([...findings].reverse()), selected);
  assert.equal(selected.selectedFinding.issueKey, 'A');
  assert.equal(selected.eligibleCount, 5);
  assert.equal(selected.selectedFinding.message, undefined);
  assert.throws(() => selected.allowedPaths.push('more'), TypeError);
  for (const rule of ['S3923', 'S1764', 'S905', 'S2201', 'S1862']) {
    assert.equal(plan([{ ...finding, rule: `javascript:${rule}` }]).status, 'planned');
  }
});

test('empty and unsupported inputs have no allowed files, with deterministic rejection counts', () => {
  assert.equal(plan([]).status, 'no_eligible_findings');
  const unsafe = ['src/../a.js', '/src/a.js', 'src/a.test.js', 'src/config.js', 'src/docs/a.js', 'src/generated/a.js',
    'src/node_modules/a.js', 'src/vendor/a.js', 'src/a.min.js', 'src/hidden/.a.js', 'test/a.js'];
  const rejected = [...unsafe.map(filePath => ({ filePath })), { projectKey: 'another' }, { branch: 'dev' },
    { issueKey: 'bad key' }, { status: 'CLOSED' }, { rule: 'javascript:S1' }, { filePath: 'src/missing.js' },
    ...[0, null, -1, 1.5, 11].map(line => ({ line }))];
  const result = plan(rejected.map(fields => ({ ...finding, ...fields })));
  assert.equal(result.selectedFinding, null);
  assert.deepEqual(result.allowedPaths, []);
  assert.deepEqual(result.rejectionCounts, { SOURCE_PATH: unsafe.length, IDENTITY: 2, ISSUE_KEY: 1,
    NOT_ACTIONABLE: 1, UNSUPPORTED_RULE: 1, NOT_TRACKED_SOURCE: 1, INVALID_LINE: 5 });
});

test('local target, origin, committed HEAD and checkpoint location fail closed before HTTP', async t => {
  const { options, calls } = fixture(t);
  for (const invalid of [{ projectKey: 'other' }, { repository: 'other/repo' }, { branch: 'other' },
    { baselineCommit: 'abc' }, { baselineCommit: stale }, { storageDir: join(options.repo, 'runs') }]) {
    await assert.rejects(startPlanning({ ...options, ...invalid }));
  }
  git(options.repo, 'remote', 'set-url', 'origin', `https://github.com.evil.invalid/${repository}.git`);
  await assert.rejects(startPlanning(options), /LOCAL_IDENTITY/);
  assert.equal(calls.length, 0);
  assert.equal(fs.existsSync(join(options.repo, 'runs')), false);
});

test('rejects GitHub drift, stale or changing analysis, malformed data and credential echoes', async t => {
  const { options, responses } = fixture(t);
  const github = `/repos/${repository}/branches/main`;
  const sonar = '/api/project_analyses/search';
  const initial = responses[sonar];
  const remote = responses[github];
  let reads = 0;
  for (const [i, [path, bad]] of [
    [github, { name: branch, commit: { sha: stale } }],
    [github, () => ++reads === 1 ? remote : { name: branch, commit: { sha: stale } }],
    [sonar, { analyses: [{ key: 's', revision: stale, date }] }],
    [sonar, () => ({ analyses: [{ ...initial.analyses[0], key: `scan-${++reads}` }] })],
    [sonar, { analyses: [{ key: 'private-token', revision: options.baselineCommit, date }] }],
    ['/api/qualitygates/project_status', {}],
    [github, () => { throw new Error('private-token'); }]
  ].entries()) {
    const saved = responses[path];
    responses[path] = bad;
    const runId = `failure-${i}`;
    await assert.rejects(startPlanning({ ...options, runId, sonarToken: 'private-token' }), /Planning workflow failed/);
    assert.doesNotMatch(JSON.stringify(records(options, runId)), /private-token|private-message/);
    responses[path] = saved;
  }
});

test('analysis and GitHub adapters reject malformed identity, unsafe origins, timeout and cancellation', async () => {
  for (const analyses of [[], [null], [{ key: 'A', date }], [{ key: 'A', revision: stale, date: 'bad' }],
    [{ key: 'A', revision: stale, date: '2026-02-30T00:00:00Z' }]]) {
    await assert.rejects(fetchLatestAnalysis({ ...target, fetchImpl: () => Response.json({ analyses }) }), { code: 'INVALID_RESPONSE' });
  }
  const fetchImpl = () => Response.json({ name: branch, commit: { sha: 'short' } });
  await assert.rejects(fetchBranchRevision({ ...target, fetchImpl }), { code: 'INVALID_RESPONSE' });
  await assert.rejects(fetchBranchRevision({ ...target, host: 'http://github.com', fetchImpl }), TypeError);
  await assert.rejects(fetchBranchRevision({ ...target, signal: AbortSignal.abort('private'), fetchImpl }), { code: 'CANCELLED' });
  await assert.rejects(fetchBranchRevision({ ...target, timeout: 5, fetchImpl: () => new Promise(() => {}) }), { code: 'TIMEOUT' });
  await assert.rejects(fetchBranchRevision({ ...target, fetchImpl: () => new Response('private', { status: 403 }) }),
    { message: 'GitHub: HTTP 403' });
  await assert.rejects(fetchBranchRevision({ ...target, fetchImpl: () => new Response('x'.repeat(2100000)) }), { code: 'SIZE_LIMIT' });
});

test('resume rejects changed inputs, stale revisions and re-checksummed invalid discovery records', async t => {
  const { options, responses } = fixture(t);
  const { runId, checkpoint } = await pause(options);
  const resume = overrides => resumePlanning({ ...options, runId, ...overrides });
  await assert.rejects(resume({ env: { DAWNPR_MAX_CHANGED_LINES: '5' } }), /Invalid planning checkpoint/);
  responses['/api/project_analyses/search'].analyses[0].key = 'different';
  await assert.rejects(resume(), /analysis mismatch/);
  const { checksum, ...record } = JSON.parse(fs.readFileSync(checkpoint.filePath));
  const state = record.checkpoint.state;
  state.nodes.discover.content.findings[0].branch = 'other';
  state.steps[0].output = state.nodes.discover;
  const updated = createHash('sha256').update(JSON.stringify(record)).digest('hex');
  assert.notEqual(updated, checksum);
  fs.writeFileSync(checkpoint.filePath, JSON.stringify({ ...record, checksum: updated }));
  await assert.rejects(resume(), /Invalid planning discovery/);
});

test('CLI is anonymous by default, supports explicit auth and JSON, and sanitizes errors', async t => {
  const { options, calls, responses } = fixture(t);
  const args = ['--repo', options.repo, '--repository', repository, '--project', projectKey,
    '--branch', branch, '--baseline', options.baselineCommit];
  const stdout = [], stderr = [];
  const env = { GITHUB_TOKEN: 'private-github', SONARQUBE_TOKEN: 'private-sonar', DAWNPR_MODE: 'live' };
  const cli = extra => main([...args, ...extra], { ...options, env,
    output: { log: value => stdout.push(value), error: value => stderr.push(value) } });
  assert.equal(await cli([]), 0);
  assert.match(stdout[0], /Baseline verified:[\s\S]*Selected: A[\s\S]*Quality gate: ERROR[\s\S]*Checkpoint/);
  assert.ok(calls.every(call => !call.init.headers.Authorization));
  responses['/api/issues/search'] = { issues: [], paging: { pageIndex: 1, pageSize: 100, total: 0 } };
  assert.equal(await cli(['--auth', '--json']), 0);
  assert.equal(JSON.parse(stdout[1]).plan.status, 'no_eligible_findings');
  assert.ok(calls.slice(6).every(call => call.init.headers.Authorization));
  assert.equal(await cli(['--resume=']), 2);
  assert.equal(await cli(['--token=private-token']), 2);
  assert.equal(await cli(['--resume', 'missing']), 1);
  assert.equal(await cli(['--branch', 'wrong']), 1);
  assert.doesNotMatch(JSON.stringify([stdout, stderr]), /private-|Bearer/);
});
