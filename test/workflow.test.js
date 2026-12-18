import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repairer, reviewer, startWorkflow, resumeWorkflow } from '../src/workflow/runner.js';

function fixture(t) {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dawnpr-'));
  t.after(() => fs.rmSync(storageDir, { recursive: true, force: true }));
  return { storageDir, runId: 'fixture-1', input: { task: 'run-maintenance', findingIndex: 1 } };
}

function checkpointFile({ storageDir, runId }, number) {
  return path.join(storageDir, runId, `checkpoint-${String(number).padStart(4, '0')}.json`);
}

function started(events) {
  return events.filter(event => event.kind === 'workflow.step.started').map(event => event.nodeId);
}

test('Omega passes the selected finding and proposed change through ordered tool steps', async t => {
  const options = fixture(t);
  const { result, events } = await startWorkflow(options);
  assert.equal(result.status, 'succeeded', result.steps.at(-1)?.error);
  assert.deepEqual(started(events), ['planner', 'repairer', 'reviewer']);
  for (const event of events) {
    assert.equal(event.workflowId, result.workflowId);
    assert.equal(event.workflowRunId, result.id);
    assert.equal(event.traceId, result.traceId);
    assert.ok(Number.isFinite(Date.parse(event.timestamp)));
  }
  const [plan, repair, review] = result.steps;
  assert.deepEqual(plan.input, options.input);
  assert.equal(plan.output.content.finding.findingId, 'SONAR-002');
  assert.deepEqual(repair.input, plan.output.content);
  assert.deepEqual(review.input, repair.output.content);
  assert.equal(review.input.change.before, plan.output.content.finding.source);
  assert.equal(review.input.change.after, 'return 25;');
  assert.deepEqual(result.output.content, { findingId: 'SONAR-002', approved: true });
});

test('tools reject broken handoffs and the reviewer rejects altered behavior and targets', async t => {
  assert.throws(() => repairer({}), /planner finding/);
  assert.throws(() => reviewer({}), /proposal/);
  const { result } = await startWorkflow(fixture(t));
  const proposal = result.steps[1].output.content;
  assert.throws(() => reviewer({ change: proposal.change }), /proposal/);
  for (const edit of [{ after: 'return 0;' }, { file: 'other.js' }, { line: 77 }, { before: 'other' }]) {
    const verdict = reviewer({ ...proposal, change: { ...proposal.change, ...edit } });
    assert.equal(verdict.approved, false);
  }
});

test('disk records preserve native snapshots, identifiers and original input without overwrites', async t => {
  const options = fixture(t);
  const { result } = await startWorkflow(options);
  assert.ok(result.checkpoints.length >= 3);
  for (const [index, snapshot] of result.checkpoints.entries()) {
    const record = JSON.parse(fs.readFileSync(checkpointFile(options, index + 1)));
    assert.deepEqual(record.input, options.input);
    assert.equal(record.runId, options.runId);
    assert.equal(record.workflowRunId, result.id);
    assert.equal(record.workflowId, result.workflowId);
    assert.equal(record.traceId, result.traceId);
    assert.deepEqual(record.checkpoint, JSON.parse(JSON.stringify(snapshot)));
  }
  const files = fs.readdirSync(path.join(options.storageDir, options.runId));
  assert.equal(files.length, result.checkpoints.length);
  await assert.rejects(startWorkflow(options), { code: 'EEXIST' });
  await assert.rejects(resumeWorkflow(options), /no remaining stages/);
});

test('a drained run resumes natively from disk without executing planner twice', async t => {
  const options = fixture(t);
  const controller = new AbortController();
  const first = await startWorkflow({ ...options, drain: controller.signal, onEvent(event) {
    if (event.kind === 'workflow.step.finished') controller.abort();
  } });
  assert.equal(first.result.status, 'waiting');
  assert.deepEqual(started(first.events), ['planner']);
  const saved = fs.readFileSync(checkpointFile(options, 1));
  const { result, events } = await resumeWorkflow({ runId: options.runId, storageDir: options.storageDir });
  assert.equal(result.status, 'succeeded');
  assert.notEqual(result.id, first.result.id);
  assert.deepEqual(started(events), ['repairer', 'reviewer']);
  assert.deepEqual(result.steps[0].input, options.input);
  assert.equal(result.output.content.findingId, 'SONAR-002');
  assert.deepEqual(fs.readFileSync(checkpointFile(options, 1)), saved);
  assert.equal(JSON.parse(fs.readFileSync(checkpointFile(options, 2))).workflowRunId, result.id);
});

test('resuming an earlier checkpoint appends new snapshots without replacing history', async t => {
  const { storageDir, runId } = fixture(t);
  const options = { storageDir, runId };
  const first = await startWorkflow(options);
  const count = first.result.checkpoints.length;
  const saved = fs.readFileSync(checkpointFile(options, count));
  const { result, events } = await resumeWorkflow({ ...options, checkpointNumber: 2 });
  assert.deepEqual(started(events), ['reviewer']);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.output.content, { findingId: 'SONAR-001', approved: true });
  assert.deepEqual(fs.readFileSync(checkpointFile(options, count)), saved);
  assert.equal(JSON.parse(fs.readFileSync(checkpointFile(options, count + 1))).workflowRunId, result.id);
});

test('missing, damaged and foreign checkpoints fail before execution', async t => {
  const options = fixture(t);
  await assert.rejects(resumeWorkflow(options), /not found/);
  await startWorkflow(options);
  await assert.rejects(resumeWorkflow({ ...options, checkpointNumber: 99 }), /not found/);
  const file = checkpointFile(options, 1);
  const record = JSON.parse(fs.readFileSync(file));
  for (const [contents, message] of [
    ['{', /invalid JSON/],
    [JSON.stringify({ ...record, runId: 'foreign' }), /ownership/],
    [JSON.stringify({ ...record, checkpoint: {} }), /Corrupted checkpoint/]
  ]) {
    fs.writeFileSync(file, contents);
    await assert.rejects(resumeWorkflow({ ...options, checkpointNumber: 1 }), message);
  }
});

test('invalid IDs and non-fixture input are rejected before writing anything', async t => {
  const options = fixture(t);
  for (const runId of ['', '.', '..', '../run', '/tmp', 'a/b', 'a\\b', 'a b', 'x'.repeat(97), null, 3]) {
    await assert.rejects(startWorkflow({ ...options, runId }), /Invalid run ID/);
    await assert.rejects(resumeWorkflow({ ...options, runId }), /Invalid run ID/);
  }
  await assert.rejects(startWorkflow({ ...options, input: { ...options.input, findingIndex: 99 } }), /findingIndex/);
  const input = { ...options.input, GITHUB_TOKEN: 'not-a-real-token' };
  await assert.rejects(startWorkflow({ ...options, input }), /Invalid fixture input/);
  assert.deepEqual(fs.readdirSync(options.storageDir), []);
});
