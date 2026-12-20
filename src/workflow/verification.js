import fs from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AgentWorkflowRunner } from '@future-agi/omega-core';
import { isolatedExecutor } from '../adapters/regression.js';
import { applyCandidate, baselineSource, cleanupRepairWorkspace, createRepairWorkspace,
  inspectWorkspaceChanges, verifyLocalBaseline } from '../workspace/repository.js';
import { discoverRepairPlan, ensureSeparateStorage, targetInput } from './planning.js';
import { existingHistory } from './history.js';
import { WorkflowPersistence } from './persistence.js';
import { readCompletedCandidate } from './repair.js';

const stages = ['evidence', 'baseline', 'candidate', 'decision'];
const workflow = {
  id: 'dawnpr-regression-verification', version: '1.0.0', name: 'Independent regression verification',
  entryNodeIds: ['evidence'], outputNodeId: 'decision',
  nodes: stages.map((tool, i) => ({ id: tool, kind: 'tool', config: {
    tool, inputFrom: i ? `nodes.${stages[i - 1]}.content` : 'input'
  } })),
  edges: stages.slice(1).map((target, i) => ({ id: `to-${target}`, source: stages[i], target, kind: 'next' }))
};

const errors = new Set(['ISOLATION_UNAVAILABLE', 'DEPENDENCY_MISMATCH', 'TERMINATION_UNCONFIRMED',
  'CANCELLED', 'TIMEOUT', 'OUTPUT_LIMIT', 'INVALID_REPORT']);
const counts = ['tests', 'passed', 'failed', 'skipped', 'todo', 'cancelled'];
function isConfirmedResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }

  if ('error' in raw) {
    return Object.keys(raw).length === 1
      && errors.has(raw.error)
      && raw.error !== 'TERMINATION_UNCONFIRMED';
  }

  return counts.every(key =>
    Number.isSafeInteger(raw[key]) && raw[key] >= 0
  )
    && typeof raw.suite === 'string'
    && /^[a-f0-9]{64}$/.test(raw.suite)
    && Number.isSafeInteger(raw.exitCode)
    && raw.exitCode >= 0;
}
function summarize(raw, durationMs, previous) {
  if (raw?.error) return { durationMs, error: errors.has(raw.error) ? raw.error : 'INVALID_REPORT' };
  if (!counts.every(key => Number.isSafeInteger(raw?.[key]) && raw[key] >= 0)
    || typeof raw.suite !== 'string' || !/^[a-f0-9]{64}$/.test(raw.suite)) return { durationMs, error: 'INVALID_REPORT' };
  const summary = { durationMs, suite: raw.suite };
  for (const key of counts) summary[key] = raw[key];
  if (!raw.tests) summary.error = 'MISSING_TESTS';
  else if (raw.skipped || raw.todo || raw.cancelled) summary.error = 'INCOMPLETE_SUITE';
  else if (raw.exitCode !== 0 || raw.failed || raw.passed !== raw.tests) summary.error = 'TEST_FAILURE';
  else if (previous && (raw.tests !== previous.tests || raw.suite !== previous.suite)) summary.error = 'SUITE_CHANGED';
  return summary;
}

function inspect(workspace, plan, bytes, expected) {
  applyCandidate(workspace, bytes);
  const result = inspectWorkspaceChanges({ workspace, policy: plan });
  if (!result.approved || !Buffer.from(result.patch).equals(bytes)) return null;
  const { approved, reasons, changedFiles, addedLines, deletedLines, totalChangedLines } = result;
  const policy = { approved, reasons, changedFiles, addedLines, deletedLines, totalChangedLines };
  return isDeepStrictEqual(policy, expected) ? policy : null;
}

function session(options, repo, store, history, owner) {
  const { runId, storageDir, signal, timeout = 120000, executor = isolatedExecutor(process.env.DAWNPR_VERIFY_IMAGE) } = options;
  const workspaces = {};
  const cleanup = { baseline: 'not_created', candidate: 'not_created' };
  const record = { schemaVersion: 1, repairRunId: runId, verificationRunId: store.runId,
    baseline: null, candidate: null, policy: null, reasons: [] };
  const reject = reason => { record.reasons.push(reason); return { rejected: reason }; };
  async function evidence() {
    let failure = 'INVALID_EVIDENCE';
    try {
      const { bytes, outcome } = await readCompletedCandidate({ storageDir, runId });
      failure = 'STALE_BASELINE';
      const { repository, projectKey, branch, baselineCommit } = outcome;
      const request = { ...options, repository, projectKey, branch, baselineCommit, timeout: Math.min(timeout, 15000) };
      const target = targetInput(request);
      if (owner && owner.attemptId !== outcome.attemptId) return reject('INVALID_EVIDENCE');
      const plan = await discoverRepairPlan(
  repo, target, request,
  owner ? history : undefined,
  owner ? { owner } : undefined
);
      if (!isDeepStrictEqual(plan.analysis, outcome.analysis) || !isDeepStrictEqual(plan.selectedFinding, outcome.selectedFinding)
        || !isDeepStrictEqual(plan.allowedPaths, outcome.allowedPaths) || plan.maxChangedLines !== outcome.maxChangedLines
        || [options.githubToken, options.sonarToken].some(value => value && JSON.stringify(plan).includes(value))) {
        return reject('STALE_AUTHORIZATION');
      }
      Object.assign(record, { baselineCommit, repository, analysis: plan.analysis, selectedFinding: plan.selectedFinding,
        patchSha256: outcome.artifact.sha256 });
      failure = 'WORKSPACE_FAILED';
      for (const name of ['baseline', 'candidate']) {
        workspaces[name] = createRepairWorkspace({ sourcePath: repo, baselineCommit });
        cleanup[name] = 'pending';
      }
      failure = 'PATCH_APPLICATION_FAILED';
      record.policy = inspect(workspaces.candidate, plan, bytes, outcome.policy);
      if (!record.policy) return reject('PATCH_MISMATCH');
      failure = 'DEPENDENCY_MISMATCH';
      const lock = baselineSource(workspaces.baseline, 'package-lock.json');
      const manifest = JSON.parse(lock);
      if (![2, 3].includes(manifest.lockfileVersion) || !manifest.packages?.['']
        || fs.existsSync(join(workspaces.baseline.workspacePath, 'node_modules'))) return reject(failure);
      record.lockDigest = createHash('sha256').update(lock).digest('hex');
      verifyLocalBaseline(repo, target);
      return { baselineCommit, patchSha256: record.patchSha256, policy: record.policy, lockDigest: record.lockDigest };
    } catch {
      return reject(signal?.aborted ? 'CANCELLED' : failure);
    }
  }

  async function run(name) {
    if (record.reasons.length) return { skipped: true };
    const start = performance.now();
    let raw;
    cleanup[name] = 'deferred';
    try {
      raw = signal?.aborted ? { error: 'CANCELLED' } : await executor({ workspace: workspaces[name].workspacePath,
        lockDigest: record.lockDigest, timeout, signal });
    } catch {
      raw = { error: 'TERMINATION_UNCONFIRMED' };
    }
    if (isConfirmedResult(raw)) {
      cleanup[name] = 'pending';

      if (signal?.aborted) raw = { error: 'CANCELLED' };
    } else {
      raw = { error: 'TERMINATION_UNCONFIRMED' };
    }
    const summary = summarize(raw, Math.ceil(performance.now() - start), record.baseline);
    record[name] = summary;
    if (summary.error) {
      const failed = name === 'baseline' ? 'BASELINE_FAILURE' : 'CANDIDATE_REGRESSION';
      record.reasons.push(failed, summary.error);
    }
    return summary;
  }

  function close() {
    for (const [name, workspace] of Object.entries(workspaces)) {
      if (cleanup[name] !== 'pending') continue;
      try {
        cleanupRepairWorkspace(workspace);
        cleanup[name] = 'completed';
      } catch {
        cleanup[name] = 'failed';
        record.reasons.push('CLEANUP_FAILED');
      }
    }
  }
  function decision() {
    close();
    const uncertain = Object.values(cleanup).some(status => ['deferred', 'failed'].includes(status));
    let status = record.reasons.length ? 'rejected' : 'regression_passed';
    if (uncertain) status = 'reconciliation_required';
    return { ...record, status, cleanup, semanticReview: 'pending', sonarResolution: 'unverified' };
  }
  return { close, actions: { evidence, baseline: () => run('baseline'), candidate: () => run('candidate'), decision } };
}

function storage(storageDir, runId) {
  const repair = new WorkflowPersistence(storageDir, runId, workflow);
  const id = createHash('sha256').update(repair.runId).digest('hex');
  return new WorkflowPersistence(storageDir, `verify-${id}`, workflow);
}

function uncertain(store, runId) {
  return { repairRunId: runId, verificationRunId: store.runId, status: 'reconciliation_required', reasons: ['INCOMPLETE_VERIFICATION'] };
}

// One deterministic verification ID per repair. A missing final record is never permission to replay.
export async function recoverVerification({ storageDir, runId }) {
  const store = storage(storageDir, runId);
  return store.withOwnership(() => verificationSnapshot(storageDir, runId));
}

export function verificationSnapshot(storageDir, runId) {
    const store = storage(storageDir, runId);
    try {
      const { input, checkpoint } = store.loadCheckpoint();
      const path = join(store.dir, 'verification.json');
      const stat = fs.lstatSync(path);
      if (stat.isFile() && stat.size <= 65536 && stat.nlink === 1 && checkpoint.phase === 'finished'
        && input.repairRunId === runId && checkpoint.state.nodes.decision.ok) {
        const saved = JSON.parse(fs.readFileSync(path, 'utf8'));
        if (saved.verificationRunId === store.runId && saved.repairRunId === runId
          && isDeepStrictEqual(saved, checkpoint.state.nodes.decision.content)) return saved;
      }
    } catch {
      // A partial publication, damaged record or interrupted node requires manual reconciliation.
    }
    return uncertain(store, runId);
}

export async function startVerification(options) {
  const { runId, storageDir = 'runs', timeout = 120000 } = options;
  if (options.execute !== true || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 600000) {
    throw new Error('Explicit execution and bounded timeout required');
  }
  const repo = fs.realpathSync(options.repo);
  ensureSeparateStorage(repo, storageDir);
  const store = storage(storageDir, runId);
  if (fs.existsSync(store.dir)) return recoverVerification(options);
  return store.withOwnership(async () => {
    const input = { repairRunId: runId, verificationRunId: store.runId };
    const history = existingHistory(storageDir);
    const owner = history?.get(runId);
    if (owner && owner.status !== 'candidate') return uncertain(store, runId);
    const attempt = session(options, repo, store, history, owner);
    const runner = new AgentWorkflowRunner({ durability: 'sync', maxConcurrency: 1, journal: false,
      onCheckpoint(checkpoint, context) { store.saveCheckpoint(checkpoint, context, input); }
    });
    for (const name of stages) {
      runner.runtime.tools.register({ name, description: `Regression verification: ${name}`, inputSchema: { type: 'object' },
        async execute() {
          try { return await attempt.actions[name](); }
          catch { throw new Error('Verification stage failed'); }
        }
      });
    }
    let decision;
    try {
      const result = await runner.run(workflow, { input });
      if (result.status === 'succeeded') {
        store.saveVerification(result.output.content);
        decision = result.output.content;
      }
    } catch {
      decision = uncertain(store, runId);
    } finally {
      attempt.close();
    }
    decision ??= uncertain(store, runId);
    if (owner) history.transition(owner, decision.status === 'regression_passed' ? 'verified' : decision.status, input);
    return decision;
  }, { create: true });
}