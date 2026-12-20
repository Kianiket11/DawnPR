import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AgentWorkflowRunner } from '@future-agi/omega-core';
import { normalizeTirionUsage, runTirion } from '../adapters/tirion.js';
import {
  baselineSource, cleanupRepairWorkspace, createRepairWorkspace,
  inspectWorkspaceChanges, verifyLocalBaseline
} from '../workspace/repository.js';
import { discoverRepairPlan, ensureSeparateStorage, targetInput } from './planning.js';
import { buildRepairPrompt, sensitive } from './repair-prompt.js';
import { planningHistory } from './history.js';
import { WorkflowPersistence } from './persistence.js';

const stages = ['plan', 'intent', 'execute', 'inspect', 'publish'];
const workflow = {
  id: 'dawnpr-candidate-repair', version: '1.0.0', name: 'DawnPR candidate repair',
  entryNodeIds: ['plan'], outputNodeId: 'publish',
  nodes: stages.map((tool, index) => ({
    id: tool, kind: 'tool', config: {
      tool, inputFrom: index ? `nodes.${stages[index - 1]}.content` : 'input'
    }
  })),
  edges: stages.slice(1).map((target, index) => ({ id: `to-${target}`, source: stages[index], target, kind: 'next' }))
};

const failures = new Set(['invalid_json', 'process_exit', 'invalid_result', 'unsafe_execution', 'permission_denied',
  'timeout', 'cancelled', 'provider_failure', 'not_found', 'launch_failed', 'process_error', 'stream_error', 'output_limit']);

// Never store session text, tool diagnostics or arbitrary fields supplied by an executor.
function executionSummary(result, signal) {
  const durationMs = Number.isSafeInteger(result?.durationMs) && result.durationMs >= 0 ? result.durationMs : null;
  const usage = normalizeTirionUsage(result?.usage);
  let classification = 'ambiguous';
  if (
    result?.success === false &&
    failures.has(result.reason) &&
    durationMs !== null &&
    typeof result.workspaceMayHaveChanged === 'boolean'
  ) {
    classification = result.reason;
  }
  if (result?.success === true && result.exitClassification === 'success' && result.exitCode === 0
    && !result.reason && durationMs !== null) classification = 'success';
  if (signal?.aborted && classification !== 'ambiguous') {
    classification = 'cancelled';
  }
  if (result?.terminationUnconfirmed) classification = 'ambiguous';
  return { classification, durationMs, usage };
}

function policySummary(workspace, plan, secrets) {
  const policy = { allowedPaths: [plan.selectedFinding.filePath], maxChangedFiles: 1, maxChangedLines: plan.maxChangedLines };
  try {
    const { patch, approved, reasons, changedFiles, addedLines, deletedLines, totalChangedLines } =
      inspectWorkspaceChanges({ workspace, policy });
    const decision = { approved, reasons, changedFiles, addedLines, deletedLines, totalChangedLines };
    if (patch && sensitive(patch, secrets)) {
      return { decision: { ...decision, approved: false, reasons: ['SENSITIVE_PATCH'] } };
    }
    return { decision, patch };
  } catch {
    return {
      decision: {
        approved: false, reasons: ['INSPECTION_FAILED'], changedFiles: 0,
        addedLines: 0, deletedLines: 0, totalChangedLines: 0
      }
    };
  }
}

function outcomeStatus(execution, policy, cleanup) {
  if (!execution) return 'no_eligible_findings';
  if (cleanup !== 'completed' || execution.classification === 'ambiguous') return 'reconciliation_required';
  if (execution.classification !== 'success') return 'failed';
  return policy?.approved ? 'candidate' : 'rejected';
}

function session(store, repo, input, options, history, owner) {
  const { target, attemptId } = input;
  const { signal, tirionTimeout = 120, tirion = runTirion } = options;
  const secrets = [options.sonarToken, options.githubToken, options.env?.SONARQUBE_TOKEN, options.env?.GITHUB_TOKEN,
  process.env.SONARQUBE_TOKEN, process.env.GITHUB_TOKEN].filter(Boolean);
  let plan, workspace, intentSaved = false, invoked = false, unconfirmed = false;
  let execution = null, policy = null, patch = null, cleanup = 'not_required';

  function protect(value) {
    if (sensitive(JSON.stringify(value), secrets)) throw new Error('Unsafe repair data');
    return value;
  }
  function close() {
    if (!workspace || cleanup !== 'pending') return;
    if (unconfirmed) {
      cleanup = 'deferred';
      return;
    }
    try {
      cleanupRepairWorkspace(workspace);
      cleanup = 'completed';
    } catch {
      cleanup = 'failed';
    }
  }
  const actions = {
    async plan() {
      plan = protect(await discoverRepairPlan(repo, target, options, history, { reserve: owner, expected: options.expectedSelection }));
      return plan;
    },
    async intent() {
      if (!plan.selectedFinding) return { execute: false };
      workspace = createRepairWorkspace({ sourcePath: repo, baselineCommit: target.baselineCommit });
      cleanup = 'pending';
      const fresh = await discoverRepairPlan(repo, target, options, history, { owner });
      // Other reservations may change counts, never the authorized finding or limits.
      const expected = history ? { ...plan, eligibleCount: fresh.eligibleCount, rejectionCounts: fresh.rejectionCounts } : plan;
      if (!isDeepStrictEqual(fresh, expected)) throw new Error('Repair authorization changed');
      return { execute: true, attemptId, selectedFinding: plan.selectedFinding, allowedPaths: plan.allowedPaths };
    },
    async execute() {
      if (!workspace) return { skipped: true };
      if (invoked || !intentSaved || !isDeepStrictEqual(targetInput(options), target)) throw new Error('Invalid execution intent');
      verifyLocalBaseline(repo, target);
      const prompt = buildRepairPrompt(plan.selectedFinding, baselineSource(workspace, plan.allowedPaths[0]),
        target.maxChangedLines, secrets);
      history?.transition(owner, 'running');
      invoked = true;
      // Never clean a checkout while the external operation is still outstanding.
      unconfirmed = true;
      try {
        const result = await tirion({ workspace: workspace.workspacePath, prompt, timeout: tirionTimeout, signal });
        execution = executionSummary(result, signal);
        unconfirmed = execution.classification === 'ambiguous';
      } catch {
        // An exception does not confirm the external process has stopped.
        unconfirmed = true;
        execution = executionSummary({ terminationUnconfirmed: true }, signal);
      }
      return execution;
    },
    inspect() {
      if (!workspace || unconfirmed) return { skipped: true };
      // Inspect even a failed invocation. Only the inspector's patch can leave this closure.
      const inspected = policySummary(workspace, plan, secrets);
      policy = inspected.decision;
      patch = inspected.patch;
      return policy;
    },
    publish() {
      close();
      const status = outcomeStatus(execution, policy, cleanup);
      const artifact = status === 'candidate' ? store.saveCandidate(patch) : null;
      return {
        schemaVersion: 1, runId: store.runId, attemptId, ...target, analysis: plan.analysis,
        selectedFinding: plan.selectedFinding, allowedPaths: plan.allowedPaths, status, execution, policy,
        artifact, cleanup, verification: 'pending'
      };
    }
  };
  return {
    actions, close, protect, intentPublished() { intentSaved = true; },
    state: () => ({ cleanup, invoked })
  };
}

function reconciliation(runId, checkpointNumber, cleanup = 'unknown') {
  return { runId, checkpointNumber, status: 'reconciliation_required', artifact: null, cleanup, verification: 'pending' };
}

async function run(store, repo, input, options) {
  const history = await planningHistory(options);
  const owner = { repairRunId: store.runId, attemptId: input.attemptId };
  const attempt = session(store, repo, input, options, history, owner);
  attempt.protect(input);
  const runner = new AgentWorkflowRunner({
    durability: 'sync', maxConcurrency: 1, journal: false,
    onCheckpoint(checkpoint, context) {
      store.saveCheckpoint(attempt.protect(checkpoint), context, input);
      if (checkpoint.completedNodeIds.includes('intent') && checkpoint.nextNodeIds.includes('execute')) {
        attempt.intentPublished();
      }
    }
  });
  for (const name of stages) {
    runner.runtime.tools.register({
      name, description: `Candidate repair: ${name}`, inputSchema: { type: 'object' },
      annotations: { readOnly: name === 'plan' || name === 'inspect' },
      async execute() {
        try {
          return attempt.protect(await attempt.actions[name]());
        } catch {
          // Tool failures are checkpointed by Omega. Do not propagate external errors.
          throw new Error(`Repair stage failed: ${name}`);
        }
      }
    });
  }
  let result;
  try {
    result = await runner.run(workflow, { input });
  } catch {
    // A checkpoint publication error after launch is not evidence that nothing ran.
    result = null;
  } finally {
    attempt.close();
  }
  const { invoked, cleanup } = attempt.state();
  if (result?.status !== 'succeeded') {
    const uncertain = invoked || cleanup === 'failed';
    if (history?.get(store.runId)?.attemptId === input.attemptId) {
      history.transition(owner, uncertain ? 'reconciliation_required' : 'failed');
    }
    if (uncertain) return reconciliation(store.runId, store.lastNumber, cleanup);
    throw new Error('Repair authorization or preparation failed');
  }
  const outcome = result.output.content;
  if (outcome.selectedFinding) history?.transition(owner, outcome.status);
  return { ...outcome, checkpointNumber: store.lastNumber };
}

/** One new attempt only. The run directory and native writer lock prevent run ID reuse. */
export async function startRepair(options) {
  const { storageDir = 'runs', runId = randomUUID(), tirionTimeout = 120 } = options;
  const overrides = ['plan', 'policy', 'allowedPaths', 'maxChangedFiles', 'maxChangedLines', 'checkpointNumber'];
  if (options.execute !== true || overrides.some(key => Object.hasOwn(options, key))
    || !Number.isSafeInteger(tirionTimeout) || tirionTimeout < 1 || tirionTimeout > 86400) {
    throw new Error('Invalid repair request');
  }
  const target = targetInput(options);
  const repo = fs.realpathSync(options.repo);
  verifyLocalBaseline(repo, target);
  ensureSeparateStorage(repo, storageDir);
  const store = new WorkflowPersistence(storageDir, runId, workflow);
  const input = { target, attemptId: randomUUID() };
  return store.withOwnership(() => run(store, repo, input, options), { create: true });
}

function validCandidate(nodes, outcome) {
  const { selectedFinding, allowedPaths, policy, execution, attemptId } = outcome;
  const intent = nodes.intent.content;
  return outcome.cleanup === 'completed' && outcome.maxChangedFiles === 1 && selectedFinding
    && intent.execute === true && intent.attemptId === attemptId
    && isDeepStrictEqual(intent.selectedFinding, selectedFinding)
    && isDeepStrictEqual(allowedPaths, [selectedFinding.filePath]) && isDeepStrictEqual(intent.allowedPaths, allowedPaths)
    && execution.classification === 'success' && isDeepStrictEqual(nodes.execute.content, execution)
    && policy.approved === true && policy.reasons.length === 0 && policy.changedFiles === 1
    && policy.totalChangedLines === policy.addedLines + policy.deletedLines
    && policy.totalChangedLines > 0 && policy.totalChangedLines <= outcome.maxChangedLines
    && isDeepStrictEqual(nodes.inspect.content, policy);
}

// Recovery is evidence-only. Even an intent without a recorded execution may have
// crossed the external side-effect boundary. Never resume that tool or re-open its workspace.
export async function recoverRepair(options) {
  return readRepair(options, false);
}

export async function readCompletedCandidate(options) {
  const evidence = await readRepair(options, true);
  if (!evidence.bytes) throw new Error('Invalid repair evidence');
  return evidence;
}

export function candidateSnapshot(storageDir, runId) {
  return repairSnapshot(new WorkflowPersistence(storageDir, runId, workflow), true);
}

async function readRepair({ storageDir = 'runs', runId }, includeBytes) {
  const store = new WorkflowPersistence(storageDir, runId, workflow);
  return store.withOwnership(() => repairSnapshot(store, includeBytes));
}

function repairSnapshot(store, includeBytes) {
    const { runId } = store;
    try {
      const { checkpoint, input } = store.loadCheckpoint();
      const { nodes } = checkpoint.state;
      const outcome = nodes.publish?.content;
      const plan = nodes.plan?.content;
      const incomplete = () => reconciliation(runId, store.lastNumber);
      if (!checkpoint.completedNodeIds.includes('publish') || !nodes.publish.ok || outcome.schemaVersion !== 1
        || outcome.runId !== runId || input.attemptId !== outcome.attemptId || outcome.verification !== 'pending'
        || !isDeepStrictEqual(outcome.selectedFinding, plan.selectedFinding)
        || !isDeepStrictEqual(outcome.allowedPaths, plan.allowedPaths)
        || !isDeepStrictEqual(outcome.analysis, plan.analysis)
        || Object.entries(input.target).some(([key, value]) => outcome[key] !== value || plan[key] !== value)
        || outcome.status !== outcomeStatus(outcome.execution, outcome.policy, outcome.cleanup)) return incomplete();
      if (outcome.status === 'candidate') {
        if (!validCandidate(nodes, outcome)) return incomplete();
        const bytes = store.readCandidate(outcome.artifact);
        if (!bytes) return incomplete();
        if (includeBytes) {
          if (checkpoint.phase !== 'finished' || checkpoint.nextNodeIds.length
            || !isDeepStrictEqual(checkpoint.state.steps.map(step => step.nodeId), stages)
            || !stages.every(id => nodes[id].ok && checkpoint.state.steps.some(step => step.nodeId === id
              && step.status === 'succeeded' && isDeepStrictEqual(step.output, nodes[id])))) return incomplete();
          return { outcome, bytes };
        }
      } else if (outcome.artifact !== null) return incomplete();
      return { ...outcome, checkpointNumber: store.lastNumber };
    } catch {
      return reconciliation(runId, store.lastNumber);
    }
}
