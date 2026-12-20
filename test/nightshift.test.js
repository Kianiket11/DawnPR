import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { githubFixture } from '../test-support/github-publishing.js';
import { startNightshift, resumeNightshift } from '../src/workflow/nightshift.js';
import { FindingHistory } from '../src/workflow/history.js';
import { WorkflowPersistence } from '../src/workflow/persistence.js';
import { main } from '../scripts/nightshift.js';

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
