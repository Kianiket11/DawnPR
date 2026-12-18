import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

function checksum(record) {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

function checkpointName(number) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid checkpoint number');
  return `checkpoint-${String(number).padStart(4, '0')}.json`;
}

function nonempty(value) {
  return typeof value === 'string' && value.length > 0;
}

function validSnapshot(snapshot, workflow, input) {
  const nodes = workflow.nodes.map(node => node.id);
  const edges = workflow.edges.map(edge => edge.id);
  const subset = (ids, allowed) => Array.isArray(ids) && new Set(ids).size === ids.length
    && ids.every(id => allowed.includes(id));
  const state = snapshot?.state;
  return nonempty(snapshot?.id) && Number.isFinite(Date.parse(snapshot.createdAt))
    && ['after_superstep', 'finished', 'failed', 'waiting'].includes(snapshot.phase)
    && Number.isSafeInteger(snapshot.superstep) && snapshot.superstep >= 0
    && subset(snapshot.completedNodeIds, nodes) && subset(snapshot.scheduledNodeIds, nodes)
    && subset(snapshot.nextNodeIds, nodes) && subset(snapshot.matchedEdgeIds, edges)
    && state?.nodes != null && !Array.isArray(state.nodes) && typeof state.nodes === 'object'
    && isDeepStrictEqual(state.input, input) && Array.isArray(state.steps)
    && state.steps.every(step => nodes.includes(step?.nodeId) && step.kind === 'tool')
    && snapshot.completedNodeIds.every(id => state.nodes[id]?.ok === true
      && state.steps.some(step => step.nodeId === id && step.status === 'succeeded'
        && isDeepStrictEqual(step.output, state.nodes[id])));
}

export class WorkflowPersistence {
  constructor(storageDir = 'runs', runId, workflow) {
    if (typeof runId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(runId)) {
      throw new Error('Invalid run ID');
    }
    this.runId = runId;
    this.workflow = workflow;
    this.dir = path.join(storageDir, runId);
    this.lastNumber = 0;
  }

  createRun() {
    fs.mkdirSync(path.dirname(this.dir), { recursive: true });
    fs.mkdirSync(this.dir, { mode: 0o700 }); // Exclusive: never reuse an existing run.
  }

  saveCheckpoint(checkpoint, { workflowId, workflowRunId, traceId }, input) {
    const checkpointNumber = this.lastNumber + 1;
    const record = {
      runId: this.runId, checkpointNumber, workflowId, workflowVersion: this.workflow.version,
      workflowRunId, traceId, input, checkpoint
    };
    const target = path.join(this.dir, checkpointName(checkpointNumber));
    const temp = path.join(this.dir, `.${randomUUID()}.tmp`);
    const payload = JSON.stringify({ ...record, checksum: checksum(record) });
    try {
      fs.writeFileSync(temp, payload, { flag: 'wx', mode: 0o600, flush: true });
      // Unlike rename, publishing a hard link atomically fails if another writer won.
      fs.linkSync(temp, target);
      this.lastNumber = checkpointNumber;
      return { checkpointNumber, filePath: target };
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  loadCheckpoint(number) {
    if (!fs.lstatSync(this.dir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('Checkpoint run directory not found');
    }
    // Even a continuation from an older snapshot appends after the newest file.
    for (const name of fs.readdirSync(this.dir)) {
      const match = /^checkpoint-(\d+)\.json$/.exec(name);
      if (match) this.lastNumber = Math.max(this.lastNumber, Number(match[1]));
    }
    if (number === undefined) number = this.lastNumber;
    if (!number && this.lastNumber === 0) throw new Error('No checkpoints found');
    const file = path.join(this.dir, checkpointName(number));
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('Checkpoint not found');
    const raw = fs.readFileSync(file, 'utf8');
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      throw new Error('Corrupted checkpoint: invalid JSON');
    }
    if (record?.runId !== this.runId || record.checkpointNumber !== number
      || record.workflowId !== this.workflow.id || record.workflowVersion !== this.workflow.version) {
      throw new Error('Invalid checkpoint ownership or version');
    }
    const { checksum: saved, ...data } = record;
    if (checksum(data) !== saved || !nonempty(data.workflowRunId) || !nonempty(data.traceId)
      || !validSnapshot(data.checkpoint, this.workflow, data.input)) {
      throw new Error('Corrupted checkpoint: invalid checksum or snapshot');
    }
    return data;
  }
}
