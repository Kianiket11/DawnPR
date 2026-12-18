import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvidence, digest, readEvidence } from './demo-evidence.js';

const worker = fileURLToPath(new URL('./crash-worker.js', import.meta.url));
const runId = 'interrupted';
export const supported = ['darwin', 'linux'].includes(process.platform);

function launch(mode, directory) {
  const child = spawnSync(process.execPath, [worker, mode, directory], {
    stdio: ['ignore', 'ignore', 'inherit'], timeout: 30_000, killSignal: 'SIGKILL'
  });
  // A timeout also sends SIGKILL. It is a failure, never proof of crash injection.
  if (child.error) throw child.error;
  if (mode === 'crash') {
    assert.equal(child.signal, 'SIGKILL', 'Initial worker did not die from SIGKILL');
    assert.equal(child.status, null);
  } else {
    assert.equal(child.status, 0, `${mode} worker failed`);
  }
  return child;
}

function verify(directory, baseline, initial, recovery) {
  const rows = readEvidence(directory, runId);
  const reference = readEvidence(directory, 'baseline').at(-1);
  const starts = rows.filter(row => row.type === 'workflow.step.started');
  assert.deepEqual(starts.map(row => row.stageId), ['planner', 'repairer', 'reviewer']);
  assert.deepEqual(starts.map(row => row.pid), [initial.pid, initial.pid, recovery.pid]);
  assert.notEqual(initial.pid, recovery.pid);
  const [plan, repair, review] = starts;
  assert.ok(plan.workflowRunId && review.workflowRunId);
  assert.equal(plan.workflowRunId, repair.workflowRunId);
  assert.notEqual(plan.workflowRunId, review.workflowRunId);
  const killed = rows.find(row => row.type === 'worker.terminated');
  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(killed.workerPid, initial.pid);
  const boundary = rows[rows.indexOf(killed) - 1];
  assert.equal(boundary.type, 'checkpoint.published');
  assert.equal(boundary.pid, initial.pid);
  assert.equal(boundary.workflowRunId, plan.workflowRunId);
  assert.ok(rows.indexOf(killed) < rows.indexOf(review));
  const filename = `checkpoint-${String(boundary.checkpointNumber).padStart(4, '0')}.json`;
  const file = join(directory, runId, filename);
  assert.equal(digest(file), boundary.sha256, 'Original checkpoint changed');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.workflowRunId, plan.workflowRunId);
  assert.deepEqual(saved.checkpoint.completedNodeIds, ['planner', 'repairer']);
  assert.deepEqual(saved.checkpoint.nextNodeIds, ['reviewer']);
  const result = rows.at(-1);
  assert.equal(reference.pid, baseline.pid);
  for (const row of [reference, result]) {
    assert.equal(row.type, 'worker.result');
    assert.equal(row.status, 'succeeded');
    assert.ok(row.output?.findingId && typeof row.output.approved === 'boolean');
  }
  assert.equal(result.pid, recovery.pid);
  assert.equal(result.workflowRunId, review.workflowRunId);
  assert.deepEqual(result.output, reference.output);
  return { rows, starts, boundary, result };
}

export function runCrashDemo(root = 'runs') {
  if (!supported) throw new Error('The SIGKILL demo requires macOS or Linux');
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'crash-'));
  console.log(`Evidence: ${directory}`);
  const baseline = launch('baseline', directory);
  const initial = launch('crash', directory);
  const last = readEvidence(directory, runId).at(-1);
  appendEvidence(directory, runId, {
    type: 'worker.terminated', workerPid: initial.pid, signal: initial.signal,
    workflowRunId: last.workflowRunId, checkpointNumber: last.checkpointNumber
  });
  const recovery = launch('recover', directory);
  const { rows, starts, boundary, result } = verify(directory, baseline, initial, recovery);
  console.log(`Baseline PID ${baseline.pid} | interrupted run ${runId}`);
  for (const row of rows) {
    const prefix = `${row.timestamp}  PID ${row.workerPid ?? row.pid}`;
    if (row.type === 'workflow.step.started') console.log(`${prefix}  ${row.stageId} started`);
    if (row.type === 'checkpoint.published') console.log(`${prefix}  checkpoint #${row.checkpointNumber} (${row.phase})`);
    if (row.type === 'worker.terminated') console.log(`${prefix}  ${row.signal} confirmed by supervisor`);
  }
  const counts = starts.map(({ stageId }) => `${stageId}=${starts.filter(row => row.stageId === stageId).length}`);
  console.log(`PASS  ${counts.join(' ')} | reviewer in new PID ${recovery.pid}`);
  console.log(`PASS  checkpoint #${boundary.checkpointNumber} unchanged (SHA-256 ${boundary.sha256})`);
  console.log(`PASS  recovery ${result.status}, matches baseline: ${JSON.stringify(result.output)}`);
  return directory;
}

if (import.meta.main) runCrashDemo();
