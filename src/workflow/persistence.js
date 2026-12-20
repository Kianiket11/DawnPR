import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

export class RecoveryConflictError extends Error {
  constructor(runId) {
    super(`Workflow run ${runId} is already owned by another execution`);
    this.name = 'RecoveryConflictError';
    this.code = 'DAWNPR_RECOVERY_CONFLICT';
  }
}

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

function publish(dir, name, payload) {
  const target = path.join(dir, name);
  const temp = path.join(dir, `.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, payload, { flag: 'wx', mode: 0o600, flush: true });
    // Unlike rename, publishing a hard link atomically fails if another writer won.
    fs.linkSync(temp, target);
    return target;
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

const patchName = 'candidate.patch';
const patchLimit = 1024 * 1024;
const patchDigest = bytes => createHash('sha256').update(bytes).digest('hex');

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

  // Omega's durable claim is a separate queue record with heartbeat-based stale
  // recovery. Here the checkpoint files are authoritative. Hold a SQLite writer
  // lock for the entire execution instead: no lease expiry, PID probing or unlink.
  // Keep this sidecar in place so every contender locks the same inode.
  async withOwnership(action, { create = false } = {}) {
    if (create) {
      fs.mkdirSync(path.dirname(this.dir), { recursive: true });
    } else if (!fs.lstatSync(this.dir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error('Checkpoint run directory not found');
    }
    const db = new DatabaseSync(path.resolve(`${this.dir}.sqlite`));
    try {
      try {
        db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
      } catch (error) {
        // SQLITE_BUSY: fail immediately rather than queueing a second execution.
        if (error.errcode === 5) throw new RecoveryConflictError(this.runId);
        throw error;
      }
      if (create) fs.mkdirSync(this.dir, { mode: 0o700 });
      return await action();
    } finally {
      // Closing rolls back only this connection's transaction. SIGKILL also
      // closes the descriptor, releasing the OS lock without a stale owner.
      db.close();
    }
  }

  saveCheckpoint(checkpoint, { workflowId, workflowRunId, traceId }, input) {
    const checkpointNumber = this.lastNumber + 1;
    const record = {
      runId: this.runId, checkpointNumber, workflowId, workflowVersion: this.workflow.version,
      workflowRunId, traceId, input, checkpoint
    };
    const payload = JSON.stringify({ ...record, checksum: checksum(record) });
    const filePath = publish(this.dir, checkpointName(checkpointNumber), payload);
    this.lastNumber = checkpointNumber;
    return { checkpointNumber, filePath };
  }

  saveCandidate(patch) {
    if (!patch || typeof patch !== 'string' || Buffer.byteLength(patch) > patchLimit) throw new Error('Invalid patch');
    publish(this.dir, patchName, patch);
    return { path: patchName, sha256: patchDigest(patch) };
  }

  saveSchedule(state) {
    const temp = path.join(this.dir, `.${randomUUID()}.tmp`);
    try {
      const payload = JSON.stringify({ ...state, checksum: checksum(state) });
      fs.writeFileSync(temp, payload, { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temp, path.join(this.dir, 'schedule.json'));
    } finally { fs.rmSync(temp, { force: true }); }
  }

  loadSchedule() {
    const file = path.join(this.dir, 'schedule.json');
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > 1024 * 1024) {
      throw new Error('Invalid schedule');
    }
    const { checksum: saved, ...state } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state.runId !== this.runId || checksum(state) !== saved) throw new Error('Corrupt schedule');
    return state;
  }

  saveSummary(record) {
    this.#saveDecision(record, 'summary.json');
  }

  saveCycle(record, reconciled = false) {
    this.#saveDecision(record, reconciled ? 'reconciliation.json' : 'cycle.json');
  }

  #saveDecision(record, name) {
    const file = path.join(this.dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    const payload = JSON.stringify(record);
    if (Buffer.byteLength(payload) > 65536) throw new Error('Invalid cycle record');
    if (!stat) return publish(this.dir, name, payload);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || (stat.mode & 0o077)
      || fs.readFileSync(file, 'utf8') !== payload) throw new Error('Conflicting cycle evidence');
  }

  savePublication(record) {
    const payload = JSON.stringify(record);
    if (Buffer.byteLength(payload) > 65536) throw new Error('Invalid publication record');
    publish(this.dir, 'publication.json', payload);
  }

  saveVerification(record) {
    const payload = JSON.stringify(record);
    if (Buffer.byteLength(payload) > 65536) throw new Error('Invalid verification record');
    publish(this.dir, 'verification.json', payload);
  }

  readCandidate(artifact) {
    if (artifact?.path !== patchName) return null;
    const fd = fs.openSync(path.join(this.dir, patchName), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > patchLimit || (stat.mode & 0o077)) return null;
      const bytes = Buffer.alloc(stat.size);
      return fs.readSync(fd, bytes) === stat.size && fs.fstatSync(fd).size === stat.size
        && patchDigest(bytes) === artifact.sha256 ? bytes : null;
    } finally {
      fs.closeSync(fd);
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
