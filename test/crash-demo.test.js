import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCrashDemo, supported } from '../src/workflow/crash-demo.js';
import { startWorkflow } from '../src/workflow/runner.js';

function tempDirectory(t) {
  const root = mkdtempSync(join(tmpdir(), 'dawnpr-crash-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function evidence(directory, runId) {
  const text = readFileSync(join(directory, runId, 'events.jsonl'), 'utf8');
  const rows = text.trimEnd().split('\n').map(line => JSON.parse(line));
  for (const row of rows) {
    assert.equal(row.runId, runId);
    assert.equal(new Date(row.timestamp).toISOString(), row.timestamp);
    assert.ok(row.workflowRunId && row.type && Number.isInteger(row.pid));
  }
  return rows;
}

test('SIGKILL after repair publishes a recoverable checkpoint and only reviewer runs in the new process', {
  skip: supported ? false : 'SIGKILL demo requires macOS or Linux'
}, t => {
  const directory = runCrashDemo(tempDirectory(t));
  const baseline = evidence(directory, 'baseline');
  const rows = evidence(directory, 'interrupted');
  const starts = events => events.filter(row => row.type === 'workflow.step.started');
  const stages = ['planner', 'repairer', 'reviewer'];
  assert.deepEqual(starts(baseline).map(row => row.stageId), stages);
  assert.equal(new Set(baseline.map(row => row.pid)).size, 1);
  assert.deepEqual(starts(rows).map(row => row.stageId), stages);
  const [planner, repairer, reviewer] = starts(rows);
  assert.equal(planner.pid, repairer.pid);
  assert.notEqual(reviewer.pid, repairer.pid);
  assert.notEqual(reviewer.workflowRunId, planner.workflowRunId);
  const exit = rows.findIndex(row => row.type === 'worker.terminated');
  assert.equal(rows[exit].signal, 'SIGKILL');
  assert.equal(rows[exit].workerPid, planner.pid);
  assert.equal(rows[exit].pid, process.pid);
  assert.deepEqual(starts(rows.slice(exit + 1)), [reviewer]);
  const published = rows[exit - 1];
  assert.equal(published.type, 'checkpoint.published');
  assert.equal(published.checkpointNumber, 2);
  const bytes = readFileSync(join(directory, 'interrupted', 'checkpoint-0002.json'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), published.sha256);
  const { checkpoint } = JSON.parse(bytes);
  assert.deepEqual(checkpoint.completedNodeIds, ['planner', 'repairer']);
  assert.deepEqual(checkpoint.nextNodeIds, ['reviewer']);
  assert.equal(rows.at(-1).status, 'succeeded');
  assert.equal(rows.at(-1).pid, reviewer.pid);
  assert.deepEqual(rows.at(-1).output, baseline.at(-1).output);
});

test('checkpoint callbacks see published files and are skipped when publication fails', async t => {
  const storageDir = tempDirectory(t);
  const published = [];
  const options = {
    storageDir, runId: 'normal',
    onCheckpointPublished({ filePath, checkpointNumber, workflowRunId }) {
      const record = JSON.parse(readFileSync(filePath));
      assert.equal(record.workflowRunId, workflowRunId);
      assert.equal(record.checkpointNumber, checkpointNumber);
      published.push(checkpointNumber);
    }
  };
  const { result } = await startWorkflow(options);
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(published, result.checkpoints.map((_, index) => index + 1));
  published.length = 0;
  await assert.rejects(startWorkflow({ ...options, runId: 'removed', onEvent(event) {
    if (event.kind === 'workflow.step.started') rmSync(join(storageDir, 'removed'), { recursive: true });
  } }), /ENOENT/);
  assert.deepEqual(published, []);
});
