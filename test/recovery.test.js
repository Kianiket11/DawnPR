import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startWorkflow, resumeWorkflow, replayWorkflow } from '../src/workflow/runner.js';

function setup(t) {
  const storageDir = mkdtempSync(join(tmpdir(), 'dawnpr-ownership-'));
  const workers = [];
  t.after(async () => {
    for (const { child } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.all(workers.map(worker => worker.exit));
    rmSync(storageDir, { recursive: true, force: true });
  });

  async function prepare(runId) {
    const controller = new AbortController();
    const { result } = await startWorkflow({ storageDir, runId, drain: controller.signal,
      onEvent(event) {
        if (event.kind === 'workflow.step.finished') controller.abort();
      }
    });
    assert.equal(result.status, 'waiting');
    assert.deepEqual(result.steps.map(step => step.nodeId), ['planner']);
  }

  async function spawn(runId) {
    const child = fork(new URL('../test-support/recovery-worker.js', import.meta.url), [storageDir, runId], {
      timeout: 25_000, killSignal: 'SIGKILL'
    });
    const exit = once(child, 'exit');
    workers.push({ child, exit });
    const receive = async () => {
      const [message] = await once(child, 'message', { signal: AbortSignal.timeout(15_000) });
      return message;
    };
    assert.equal((await receive()).type, 'ready');
    return { child, exit, advance() {
      const reply = receive();
      child.send('continue');
      return reply;
    } };
  }
  return { prepare, spawn, storageDir };
}

function conflict(reply) {
  assert.equal(reply.type, 'rejected');
  assert.equal(reply.code, 'DAWNPR_RECOVERY_CONFLICT');
  assert.deepEqual(reply.stages, []);
}

test('simultaneous recoveries elect one owner; only that process executes stages', async t => {
  const { prepare, spawn, storageDir } = setup(t);
  const runId = 'shared';
  await prepare(runId);
  const contenders = await Promise.all([spawn(runId), spawn(runId)]);
  const replies = await Promise.all(contenders.map(worker => worker.advance()));
  const winner = replies.findIndex(reply => reply.type === 'holding');
  assert.notEqual(winner, -1);
  assert.deepEqual(replies[winner].stages, ['repairer']);
  conflict(replies[1 - winner]);
  await contenders[1 - winner].exit;
  // A failed acquisition/close must not release the winner's transaction.
  conflict(await (await spawn(runId)).advance());
  await assert.rejects(replayWorkflow({ storageDir, runId, checkpointNumber: 1 }), { code: 'DAWNPR_RECOVERY_CONFLICT' });
  assert.deepEqual(await contenders[winner].advance(), { type: 'succeeded', stages: ['repairer', 'reviewer'] });
  assert.deepEqual(await contenders[winner].exit, [0, null]);
  const terminal = await (await spawn(runId)).advance();
  assert.equal(terminal.type, 'rejected');
  assert.match(terminal.message, /no remaining stages/);
  assert.deepEqual(terminal.stages, []);
});

test('different runs can both hold recovery ownership at the same time', async t => {
  const { prepare, spawn } = setup(t);
  const runs = ['first', 'second'];
  await Promise.all(runs.map(prepare));
  const workers = await Promise.all(runs.map(spawn));
  const held = await Promise.all(workers.map(worker => worker.advance()));
  assert.deepEqual(held.map(reply => reply.type), ['holding', 'holding']);
  for (const worker of workers) {
    assert.deepEqual(await worker.advance(), { type: 'succeeded', stages: ['repairer', 'reviewer'] });
  }
});

test('SIGKILL releases the recovery owner and the next process reads the newest checkpoint', {
  skip: !['linux', 'darwin'].includes(process.platform) && 'requires POSIX SIGKILL'
}, async t => {
  const { prepare, spawn } = setup(t);
  await prepare('interrupted');
  const owner = await spawn('interrupted');
  const replacement = await spawn('interrupted');
  assert.deepEqual(await owner.advance(), { type: 'holding', stages: ['repairer'] });
  owner.child.kill('SIGKILL');
  assert.deepEqual(await owner.exit, [null, 'SIGKILL']);
  assert.deepEqual(await replacement.advance(), { type: 'succeeded', stages: ['reviewer'] });
});

test('normal completion and checkpoint lookup failures release ownership before process exit', async t => {
  const { prepare, storageDir } = setup(t);
  const options = { storageDir, runId: 'release' };
  await prepare(options.runId);
  await assert.rejects(replayWorkflow({ ...options, checkpointNumber: 99 }), /not found/);
  const { result } = await resumeWorkflow(options);
  assert.equal(result.status, 'succeeded');
  await assert.rejects(resumeWorkflow(options), /no remaining stages/);
  const replay = await replayWorkflow({ ...options, checkpointNumber: 2 });
  assert.equal(replay.result.status, 'succeeded');
});
