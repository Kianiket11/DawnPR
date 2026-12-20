import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AgentWorkflowRunner } from '@future-agi/omega-core';
import { publicationEvidence } from '../adapters/publishing.js';
import { normalizeTirionUsage } from '../adapters/tirion.js';
import { existingHistory, FindingHistory } from './history.js';
import { WorkflowPersistence } from './persistence.js';
import { ensureSeparateStorage, recoverPlanning, startPlanning, targetInput } from './planning.js';
import { readCompletedCandidate, recoverRepair, startRepair } from './repair.js';
import { sensitive } from './repair-prompt.js';
import { recoverVerification, startVerification } from './verification.js';
import { publicationSnapshot, startPublication } from './publishing.js';

const stages = ['history', 'planning', 'repair', 'verification', 'publication', 'decision'];
const workflow = {
  id: 'dawnpr-nightshift', name: 'Single repair cycle', version: '1.0.0',
  entryNodeIds: ['history'], outputNodeId: 'decision',
  nodes: stages.map((tool, i) => ({ id: tool, kind: 'tool', config: {
    tool, inputFrom: i ? `nodes.${stages[i - 1]}.content` : 'input'
  } })),
  edges: stages.slice(1).map((target, i) => ({ id: `to-${target}`, source: stages[i], target, kind: 'next' }))
};
const digest = text => createHash('sha256').update(text).digest('hex');
const now = () => new Date().toISOString();
const uncertain = 'reconciliation_required';
function check(ok) {
  if (!ok) throw new Error('Invalid nightshift authorization or evidence');
}

function identity(runId, repo, target, publish) {
  const id = digest(runId);
  const repairRunId = `repair-${id}`;
  const child = digest(repairRunId);
  return { schemaVersion: 1, runId, sourceDigest: digest(repo), target, execute: true, publish,
    planningRunId: `plan-${id}`, repairRunId, verificationRunId: `verify-${child}`, publicationRunId: `publish-${child}` };
}

function children(input, options, results, resumed) {
  const { planningRunId, repairRunId, verificationRunId, publicationRunId, target } = input;
  const { storageDir } = options;
  const request = { ...options, runId: repairRunId };
  function exists(id) {
    const path = join(storageDir, id);
    const dir = fs.lstatSync(path, { throwIfNoEntry: false });
    // A surviving writer sidecar without its evidence is not permission to retry.
    check(dir ? dir.isDirectory() : !fs.lstatSync(`${path}.sqlite`, { throwIfNoEntry: false }));
    return Boolean(dir);
  }
  const history = () => existingHistory(storageDir);
  function owned() {
    const row = history()?.get(repairRunId);
    check(row && row.issueKey === results.planning.selectedFinding.issueKey
      && ['repository', 'projectKey', 'branch', 'baselineCommit'].every(key => row[key] === target[key]));
    return row;
  }
  async function candidate() {
    const evidence = await readCompletedCandidate(request);
    const { outcome } = evidence;
    check(outcome.attemptId === owned().attemptId && isDeepStrictEqual(outcome.selectedFinding, results.planning.selectedFinding)
      && isDeepStrictEqual(outcome.analysis, results.planning.analysis)
      && Object.entries(target).every(([key, value]) => outcome[key] === value)
      && (!results.repair || outcome.artifact.sha256 === results.repair.patchSha256));
    return evidence;
  }
  return {
    async history() {
      const store = new FindingHistory(storageDir);
      const imported = await store.importPublished();
      check(!store.get(repairRunId) && ![planningRunId, repairRunId, verificationRunId, publicationRunId].some(exists));
      return { status: 'ready', imported };
    },
    async planning() {
      const planning = { ...options, runId: planningRunId };
      const reused = exists(planningRunId);
      check(!reused || resumed);
      const plan = reused ? await recoverPlanning(planning) : (await startPlanning(planning)).plan;
      check(Object.entries(target).every(([key, value]) => plan[key] === value));
      const counts = input.schedule ? { totalDiscovered: plan.totalDiscovered, eligibleCount: plan.eligibleCount,
        rejectionCounts: plan.rejectionCounts } : {};
      return { status: plan.status, selectedFinding: plan.selectedFinding, analysis: plan.analysis, ...counts, reused };
    },
    async repair() {
      const reused = exists(repairRunId);
      check(reused ? resumed : !history().get(repairRunId));
      if (resumed) {
        const plan = await recoverPlanning({ ...options, runId: planningRunId });
        check(isDeepStrictEqual(plan.selectedFinding, results.planning.selectedFinding)
          && isDeepStrictEqual(plan.analysis, results.planning.analysis));
      }
      let result;
      if (reused) result = await recoverRepair(request);
      else {
        try { result = await startRepair({ ...request, expectedSelection: results.planning }); }
        catch {
          // Before reservation there was no authority to invoke Tirion. After it, do not guess.
          if (!history().get(repairRunId)) return { status: 'failed', reasons: ['REPAIR_NOT_AUTHORIZED'] };
          return { status: uncertain, reasons: ['UNCERTAIN_REPAIR'] };
        }
      }
      const { status, execution, policy, artifact } = result;
      const usage = normalizeTirionUsage(execution?.usage);
      const cost = { usage, estimatedUsdMicros: usage.estimated_usd_micros ?? null };
      if (status === uncertain) return { status, reasons: ['UNCERTAIN_REPAIR'], ...cost, reused };
      const row = owned();
      check(row.status === status && row.attemptId === result.attemptId
        && isDeepStrictEqual(result.selectedFinding, results.planning.selectedFinding));
      if (status === 'candidate') await candidate();
      const reasons = status === 'failed' ? [execution.classification] : policy?.reasons ?? [];
      return { status, reasons, ...cost, patchSha256: artifact?.sha256 ?? null, reused };
    },
    async verification() {
      const reused = exists(verificationRunId);
      check(reused ? resumed : owned().status === 'candidate');
      const { outcome, bytes } = await candidate();
      const result = reused ? await recoverVerification(request) : await startVerification(request);
      const { status, reasons, baseline, candidate: regression } = result;
      if (status === 'regression_passed') {
        check(owned().status === 'verified');
        publicationEvidence(outcome, bytes, result);
      }
      return { status, reasons, baseline: baseline ?? null, candidate: regression ?? null, reused };
    },
    async publication() {
      const reused = exists(publicationRunId);
      const row = owned();
      check(input.publish && (reused ? resumed : !results.publication && row.status === 'verified'));
      const { outcome, bytes } = await candidate();
      publicationEvidence(outcome, bytes, await recoverVerification(request));
      // Completed publications need no remote call. An interrupted child can only observe GitHub.
      if (!reused || row.status !== 'published') {
        const result = await startPublication({ ...request, recoverOnly: reused });
        if (result.status !== 'published') return { status: result.status, reasons: ['PUBLICATION_UNCONFIRMED'], reused };
      }
      const { record } = publicationSnapshot(storageDir, publicationRunId);
      check(record.attemptId === row.attemptId && record.patchSha256 === results.repair.patchSha256);
      if (owned().status !== 'published') await history().importPublished();
      check(owned().pullUrl === record.pullUrl && owned().pullNumber === record.pullNumber);
      return { status: 'published', commit: record.commit, pullUrl: record.pullUrl, pullNumber: record.pullNumber,
        humanReviewRequired: true, reused };
    }
  };
}

// Each completed node durably authorizes at most its immediate successor.
function intent(name, status, input) {
  if (name === 'history' && status === 'ready') return 'planning';
  if (name === 'planning' && status === 'planned' && !input.schedule?.monitorOnly) return 'repair';
  if (name === 'repair' && status === 'candidate') return 'verification';
  if (name === 'verification' && status === 'regression_passed' && input.publish) return 'publication';
  return null;
}

function decision(input, results, checkpointNumber) {
  const last = Object.values(results).filter(stage => stage.status !== 'skipped').at(-1);
  const status = last.status === 'regression_passed' ? 'verified' : last.status;
  return { ...input, status, reasons: last.reasons ?? [], selectedFinding: results.planning.selectedFinding ?? null,
    startedAt: results.history.startedAt, finishedAt: now(), stages: { ...results },
    recovery: { checkpointNumber, reused: Object.keys(results).filter(name => results[name].reused) } };
}

function restore(store, previous, input) {
  const results = {};
  if (!previous) return results;
  const { checkpoint } = previous;
  const completed = checkpoint.state.steps.map(step => step.nodeId);
  check(isDeepStrictEqual(input, previous.input) && completed.length > 0
    && isDeepStrictEqual(completed, stages.slice(0, completed.length))
    && completed.every(id => checkpoint.completedNodeIds.includes(id))
    && (completed.length === stages.length ? checkpoint.phase === 'finished'
      : ['waiting', 'after_superstep'].includes(checkpoint.phase)
        && isDeepStrictEqual(checkpoint.nextNodeIds, [stages[completed.length]])));
  // A later checkpoint cannot replace an earlier authorization or child result.
  for (let i = 1; i < previous.checkpointNumber; i++) {
    const saved = store.loadCheckpoint(i);
    // Omega allocates a fresh workflowRunId on resume; the storage run ID stays pinned.
    check(isDeepStrictEqual(saved.input, input)
      && saved.checkpoint.completedNodeIds.every(id => isDeepStrictEqual(saved.checkpoint.state.nodes[id], checkpoint.state.nodes[id])));
  }
  for (const [index, name] of completed.entries()) {
    const result = checkpoint.state.nodes[name].content;
    if (name !== 'decision') {
      check(result.intent === intent(name, result.status, input));
      if (index) check((results[stages[index - 1]].intent === name) === (result.status !== 'skipped'));
    }
    results[name] = result;
  }
  return results;
}

// Inspect the native checkpoint chain without acquiring ownership or resuming execution.
export function nightshiftSnapshot(storageDir, runId) {
  const store = new WorkflowPersistence(storageDir, runId, workflow);
  const previous = store.loadCheckpoint();
  const { input } = previous;
  const { decision, ...results } = restore(store, previous, input);
  check(decision && isDeepStrictEqual(decision.stages, results));
  return { input, decision };
}

async function executeCycle(store, input, options, previous, protect, hooks) {
  const results = restore(store, previous, input);
  const actions = children(input, options, results, Boolean(previous));
  if (results.decision) {
    const saved = protect(results.decision);
    store.saveCycle(saved);
    if (results.publication.status !== uncertain || options.signal?.aborted || hooks.expired?.()) return saved;
    // A final ambiguous decision remains immutable. Only record a separate confirmed observation.
    try {
      const observed = await actions.publication();
      if (observed.status !== 'published') return saved;
      const finishedAt = existingHistory(options.storageDir).get(input.repairRunId).updatedAt;
      const reconciled = protect({ ...saved, status: 'published', finishedAt, reasons: [],
        stages: { ...saved.stages, publication: { ...observed, startedAt: results.publication.startedAt, finishedAt, intent: null } },
        recovery: { checkpointNumber: previous.checkpointNumber, reused: ['publication'] } });
      store.saveCycle(reconciled, true);
      return reconciled;
    } catch { return saved; }
  }
  let authorized = previous?.checkpoint.nextNodeIds[0] ?? 'history';
  const runner = new AgentWorkflowRunner({ durability: 'sync', maxConcurrency: 1, journal: false,
    async onCheckpoint(checkpoint, context) {
      const saved = store.saveCheckpoint(protect(checkpoint), context, input);
      authorized = checkpoint.nextNodeIds[0];
      await hooks.onCheckpointPublished?.({ ...saved, nextNodeIds: [...checkpoint.nextNodeIds] });
      const stage = checkpoint.state.steps.at(-1)?.nodeId;
      if (input.schedule && stage && stage !== 'decision') {
        hooks.onStageCommitted?.(stage, input[`${stage}RunId`] ?? null, results[stage]);
      }
    }
  });
  for (const [index, name] of stages.entries()) {
    runner.runtime.tools.register({ name, description: `Nightshift: ${name}`, inputSchema: { type: 'object' },
      async execute() {
        if (authorized !== name) throw new Error('Missing cycle intent');
        authorized = null;
        if (name === 'decision') return protect(decision(input, results, previous?.checkpointNumber ?? null));
        const startedAt = now();
        let output;
        if (index && results[stages[index - 1]].intent !== name) output = { status: 'skipped' };
        else if (hooks.expired?.() && !(previous && input[`${name}RunId`]
          && fs.existsSync(join(options.storageDir, input[`${name}RunId`])))) {
          output = { status: 'failed', reasons: ['DEADLINE'] };
        } else if (options.signal?.aborted) {
          const ambiguous = Boolean(previous) &&
            ['repair', 'verification', 'publication'].includes(name);

          output = {
            status: ambiguous ? uncertain : 'failed',
            reasons: ['CANCELLED']
          };
        }
        else {
          try {
            output = protect(await actions[name]());
          } catch {
            output = { status: name === 'planning' ? 'failed' : uncertain, reasons: [`${name.toUpperCase()}_NOT_CONFIRMED`] };
          }
        }
        results[name] = { ...output, startedAt, finishedAt: now(), intent: intent(name, output.status, input) };
        return results[name];
      }
    });
  }
  const result = previous
    ? await runner.resume(workflow, { input }, { checkpoint: previous.checkpoint, runId: previous.workflowRunId })
    : await runner.run(workflow, { input });
  check(result.status === 'succeeded');
  const record = protect(result.output.content);
  store.saveCycle(record);
  return record;
}

async function cycle(options, resume) {
  const { env = process.env, execute, publish = false, runId = resume ? undefined : randomUUID(),
    signal, fetchImpl, tirion, executor } = options;
  check(execute === true && typeof publish === 'boolean' && (!publish || env.GITHUB_TOKEN)
    && (signal === undefined || signal instanceof AbortSignal));
  const repo = fs.realpathSync(options.repo);
  const storageDir = resolve(options.storageDir ?? 'runs');
  ensureSeparateStorage(repo, storageDir);
  const store = new WorkflowPersistence(storageDir, runId, workflow);
  const githubToken = env.GITHUB_TOKEN;
  const sonarToken = env.SONARQUBE_TOKEN;
  function protect(value) {
    check(!sensitive(JSON.stringify(value), [githubToken, sonarToken]));
    return value;
  }
  protect(runId);
  const initial = resume ? undefined : protect(identity(runId, repo, targetInput(options), publish));
  return store.withOwnership(async () => {
    const previous = resume ? store.loadCheckpoint() : undefined;
    const pinned = previous?.input.target;
    const target = initial?.target ?? targetInput({ repository: options.repository ?? pinned?.repository,
      projectKey: options.projectKey ?? pinned?.projectKey, branch: options.branch ?? pinned?.branch,
      baselineCommit: options.baselineCommit ?? pinned?.baselineCommit, env });
    const input = initial ?? protect(identity(runId, repo, target, publish));
    // A scheduled child cannot be resumed outside its original budget/deadline boundary.
    if (options.schedule) {
      const { scheduleRunId, deadline, monitorOnly } = options.schedule;
      check(typeof options.expired === 'function' && typeof tirion === 'function');
      input.schedule = protect({ scheduleRunId, deadline, monitorOnly });
    }
    const { repository, projectKey, branch, baselineCommit } = target;
    const childEnv = Object.freeze({ GITHUB_TOKEN: githubToken, SONARQUBE_TOKEN: sonarToken,
      DAWNPR_MAX_CHANGED_FILES: env.DAWNPR_MAX_CHANGED_FILES, DAWNPR_MAX_CHANGED_LINES: env.DAWNPR_MAX_CHANGED_LINES });
    const request = { repository, projectKey, branch, baselineCommit, repo, storageDir, execute, history: true,
      env: childEnv, signal, fetchImpl, tirion, executor, githubToken, sonarToken };
    return executeCycle(store, input, request, previous, protect, options);
  }, { create: !resume });
}

export const startNightshift = options => cycle(options, false);
export const resumeNightshift = options => cycle(options, true);