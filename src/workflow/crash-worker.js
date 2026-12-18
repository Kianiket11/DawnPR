import { startWorkflow, resumeWorkflow } from './runner.js';
import { appendEvidence, digest } from './demo-evidence.js';

const [mode, storageDir] = process.argv.slice(2);
if (!['baseline', 'crash', 'recover'].includes(mode) || !storageDir || process.platform === 'win32') {
  throw new Error('Invalid crash demo worker invocation');
}
const runId = mode === 'baseline' ? 'baseline' : 'interrupted';
const record = (event) => appendEvidence(storageDir, runId, event);
const run = mode === 'recover' ? resumeWorkflow : startWorkflow;
const { result } = await run({
  runId, storageDir,
  onEvent({ timestamp, workflowRunId, kind, nodeId }) {
    // The native checkpoint event follows the hook. Record publication in the hook instead.
    if (kind !== 'workflow.checkpointed') {
      record({ timestamp, workflowRunId, type: kind, stageId: nodeId });
    }
  },
  onCheckpointPublished({ workflowRunId, checkpointNumber, filePath, phase, completedNodeIds, nextNodeIds }) {
    record({ type: 'checkpoint.published', workflowRunId, checkpointNumber,
      phase, completedNodeIds, nextNodeIds, sha256: digest(filePath) });
    if (mode === 'crash' && phase === 'after_superstep'
      && completedNodeIds.length === 2 && completedNodeIds.includes('planner')
      && completedNodeIds.includes('repairer') && nextNodeIds.length === 1 && nextNodeIds[0] === 'reviewer') {
      // Only this explicitly launched worker can kill itself, before Omega can schedule reviewer.
      process.kill(process.pid, 'SIGKILL');
    }
  }
});
if (result.status !== 'succeeded' || mode === 'crash') throw new Error('Unexpected demo workflow outcome');
record({ type: 'worker.result', workflowRunId: result.id, status: result.status, output: result.output.content });
