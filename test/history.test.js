import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { FindingHistory } from '../src/workflow/history.js';
import { createRepairPlan } from '../src/workflow/planner.js';

const target = { repository: 'team/project', projectKey: 'project', branch: 'main', baselineCommit: 'a'.repeat(40) };
const findings = ['b', 'a'].map(issueKey => ({ issueKey, projectKey: target.projectKey, branch: target.branch,
  rule: 'javascript:S3923', status: 'OPEN', severity: 'MAJOR', filePath: 'src/a.js', line: 1, type: 'BUG' }));
const lines = new Map([['src/a.js', 2]]);
const owner = { repairRunId: 'repair', attemptId: 'attempt' };
function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dawnpr-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('history reserves in planner order, scopes by baseline and rejects unauthorized transitions', t => {
  const dir = fixture(t);
  const history = new FindingHistory(dir);
  const plan = options => history.plan(target, { findings }, lines, options);
  assert.equal(createRepairPlan(target, { findings }, lines, new Set(['a'])).selectedFinding.issueKey, 'b');
  assert.equal(plan({ reserve: owner }).selectedFinding.issueKey, 'a');
  assert.equal(plan({ owner }).selectedFinding.issueKey, 'a');
  assert.throws(() => plan({ owner: { ...owner, attemptId: 'other' } }));
  assert.throws(() => history.transition(owner, 'verified'));
  assert.equal(plan().selectedFinding.issueKey, 'b');
  assert.equal(history.plan({ ...target, baselineCommit: 'b'.repeat(40) }, { findings }, lines).selectedFinding.issueKey, 'a');
  history.transition(owner, 'running');
  const restarted = new FindingHistory(dir);
  assert.equal(restarted.get('repair').status, 'running');
  assert.throws(() => plan({ owner }));
  restarted.transition(owner, 'reconciliation_required');
  assert.throws(() => history.transition(owner, 'running'));
  const next = { repairRunId: 'next', attemptId: 'another' };
  assert.equal(plan({ reserve: next }).selectedFinding.issueKey, 'b');
  history.transition(next, 'failed');
  assert.equal(plan().status, 'no_eligible_findings');
  assert.deepEqual(plan().rejectionCounts, { HISTORY: 2 });
});

test('two independent processes compete for one reservation and exit without releasing it', async t => {
  const dir = fixture(t);
  const workers = ['one', 'two'].map(id => {
    const child = fork(new URL('../test-support/history-worker.js', import.meta.url), [dir, id], { timeout: 15000 });
    const exit = once(child, 'exit');
    return { child, exit, ready: once(child, 'message') };
  });
  await Promise.all(workers.map(worker => worker.ready));
  const results = await Promise.all(workers.map(async ({ child, exit }) => {
    const reply = once(child, 'message');
    child.send({ target, findings: findings.slice(1), lines: [...lines] });
    const [status] = await reply;
    assert.equal((await exit)[0], 0);
    return status;
  }));
  assert.deepEqual(results.sort(), ['no_eligible_findings', 'planned']);
  const history = new FindingHistory(dir);
  assert.equal(history.plan(target, { findings }, lines).selectedFinding.issueKey, 'b');
});

test('corrupt rows, missing schema and truncated history never reset selection', t => {
  const dir = fixture(t);
  const history = new FindingHistory(dir);
  history.plan(target, { findings }, lines, { reserve: owner });
  const db = new DatabaseSync(history.path);
  try {
    db.exec("UPDATE findings SET issueKey = 'different'");
    assert.throws(() => history.get('repair'));
    db.exec('DELETE FROM findings');
    assert.throws(() => history.plan(target, { findings }, lines));
    db.exec('DROP TABLE findings');
    assert.throws(() => history.plan(target, { findings }, lines));
  } finally { db.close(); }
  fs.truncateSync(history.path);
  assert.throws(() => new FindingHistory(dir).get('repair'));
});
