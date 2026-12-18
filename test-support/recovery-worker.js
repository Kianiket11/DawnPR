import { once } from 'node:events';
import { resumeWorkflow } from '../src/workflow/runner.js';

const [storageDir, runId] = process.argv.slice(2);
const stages = [];
// A barrier at a published checkpoint lets the parent hold or kill a real
// owner without relying on how quickly individual Omega stages finish.
async function barrier(type) {
  const command = once(process, 'message');
  process.send({ type, stages });
  await command;
}

await barrier('ready');
try {
  const { result } = await resumeWorkflow({
    runId, storageDir,
    onEvent(event) {
      if (event.kind === 'workflow.step.started') stages.push(event.nodeId);
    },
    async onCheckpointPublished({ nextNodeIds }) {
      if (nextNodeIds.includes('reviewer')) await barrier('holding');
    }
  });
  process.send({ type: result.status, stages });
} catch (error) {
  process.send({ type: 'rejected', code: error.code, message: error.message, stages });
} finally {
  process.disconnect();
}
