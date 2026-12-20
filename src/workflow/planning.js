import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AgentWorkflowRunner } from '@future-agi/omega-core';
import { fetchLatestAnalysis, fetchQualityGate, fetchSonarIssues } from '../adapters/sonarqube.js';
import { fetchBranchRevision } from '../adapters/github.js';
import { loadConfig } from '../config.js';
import { committedLineCounts, verifyLocalBaseline } from '../workspace/repository.js';
import { planningHistory } from './history.js';
import { WorkflowPersistence } from './persistence.js';
import { candidatePath, createRepairPlan, projectFinding } from './planner.js';

// This allowlist is application policy, never supplied by the CLI or a checkpoint.
const trusted = Object.freeze({ repository: 'Kianiket11/DawnPR-Sandbox',
  projectKey: 'Kianiket11_DawnPR-Sandbox', branch: 'main' });
const workflow = {
  id: 'dawnpr-live-planning', name: 'DawnPR read-only planning', version: '1.0.0',
  entryNodeIds: ['discover'], outputNodeId: 'plan',
  nodes: [
    { id: 'discover', kind: 'tool', config: { tool: 'discover', inputFrom: 'input' } },
    { id: 'plan', kind: 'tool', config: { tool: 'plan', inputFrom: 'nodes.discover.content' } }
  ],
  edges: [{ id: 'discover-plan', source: 'discover', target: 'plan', kind: 'next' }]
};

function requireValid(ok, message = 'Invalid planning discovery') {
  if (!ok) throw new Error(message);
}

export function targetInput({ repository, projectKey, branch, baselineCommit, env = process.env }) {
  requireValid(isDeepStrictEqual({ repository, projectKey, branch }, trusted)
    && typeof baselineCommit === 'string' && /^[a-f0-9]{40}$/.test(baselineCommit), 'Invalid planning target');
  // Planning needs repair limits, not execution credentials or a change to live-mode validation.
  const limits = loadConfig({ DAWNPR_MAX_CHANGED_FILES: env.DAWNPR_MAX_CHANGED_FILES,
    DAWNPR_MAX_CHANGED_LINES: env.DAWNPR_MAX_CHANGED_LINES });
  return { ...trusted, baselineCommit, maxChangedFiles: Math.min(1, limits.maxChangedFiles),
    maxChangedLines: limits.maxChangedLines };
}

function validateDiscovery(data, target) {
  const { analysis, qualityGate, findings } = data ?? {};
  requireValid(analysis?.revision === target.baselineCommit && typeof analysis.key === 'string'
    && /^[\w-]{1,200}$/.test(analysis.key) && typeof analysis.timestamp === 'string'
    && Number.isFinite(Date.parse(analysis.timestamp)) && new Date(analysis.timestamp).toISOString() === analysis.timestamp);
  const { status, failedCount } = qualityGate ?? {};
  requireValid(['OK', 'WARN', 'ERROR', 'NONE'].includes(status) && Number.isSafeInteger(failedCount) && failedCount >= 0);
  requireValid(Array.isArray(findings) && findings.length <= 10000);
  const keys = new Set();
  for (const finding of findings) {
    requireValid(finding?.projectKey === target.projectKey && finding.branch === target.branch
      && !keys.has(finding.issueKey) && (finding.line === null || (Number.isSafeInteger(finding.line) && finding.line > 0))
      && [finding.issueKey, finding.rule, finding.type, finding.status, finding.severity, finding.filePath]
        .every(value => typeof value === 'string' && value.trim() && value.length <= 1024 && !/\p{Cc}/u.test(value)));
    keys.add(finding.issueKey);
  }
  requireValid(isDeepStrictEqual(structuredClone(data), { analysis: { key: analysis.key, revision: analysis.revision, timestamp: analysis.timestamp },
    qualityGate: { status, failedCount }, findings: findings.map(projectFinding) }));
}

function providers(target, options) {
  const { fetchImpl, signal, timeout, githubToken, sonarToken } = options;
  const { projectKey, branch, repository, baselineCommit } = target;
  const sonar = { projectKey, branch, token: sonarToken, fetchImpl, signal, timeout };
  async function verifyRemote() {
    const sha = await fetchBranchRevision({ repository, branch, token: githubToken, fetchImpl, signal, timeout });
    requireValid(sha === baselineCommit, 'GitHub baseline mismatch');
  }
  async function verifyAnalysis(expected) {
    const analysis = await fetchLatestAnalysis(sonar);
    requireValid(analysis.revision === baselineCommit && (!expected || isDeepStrictEqual(analysis, expected)),
      'SonarQube analysis mismatch');
    return analysis;
  }
  async function discover() {
    await verifyRemote();
    const analysis = await verifyAnalysis();
    const findings = (await fetchSonarIssues(sonar)).map(projectFinding);
    const gate = await fetchQualityGate(sonar);
    await verifyAnalysis(analysis);
    await verifyRemote();
    const data = { analysis, findings, qualityGate: { status: gate.status, failedCount: gate.failedConditions.length } };
    validateDiscovery(data, target);
    return data;
  }
  return { discover, verifyRemote, verifyAnalysis };
}

function validateRecovery(record, target) {
  const { phase, completedNodeIds, nextNodeIds, state } = record.checkpoint;
  requireValid(isDeepStrictEqual(record.input, target) && ['waiting', 'after_superstep'].includes(phase)
    && isDeepStrictEqual(completedNodeIds, ['discover']) && isDeepStrictEqual(nextNodeIds, ['plan'])
    && isDeepStrictEqual(Object.keys(state.nodes), ['discover']) && state.steps.length === 1
    && isDeepStrictEqual(state.steps[0].input, target), 'Invalid planning checkpoint');
  validateDiscovery(state.nodes.discover.content, target);
  return state.nodes.discover.content;
}

export function ensureSeparateStorage(repo, storageDir) {
  let parent = resolve(storageDir);
  requireValid(parent !== repo && !parent.startsWith(`${repo}${sep}`), 'Unsafe checkpoint location');
  while (!fs.existsSync(parent)) parent = dirname(parent);
  const real = fs.realpathSync(parent);
  requireValid(real !== repo && !real.startsWith(`${repo}${sep}`), 'Unsafe checkpoint location');
}

function planDiscovery(repo, target, discovery, history, authorization) {
  validateDiscovery(discovery, target);
  verifyLocalBaseline(repo, target);
  const paths = new Set(discovery.findings.map(item => item.filePath).filter(candidatePath));
  const lines = committedLineCounts(repo, target.baselineCommit, paths);
  verifyLocalBaseline(repo, target);
  return history ? history.plan(target, discovery, lines, authorization) : createRepairPlan(target, discovery, lines);
}

// Repair always reconstructs its own authorization, never from a caller-supplied plan.
export async function discoverRepairPlan(repo, target, options, history, authorization) {
  requireValid(isDeepStrictEqual(targetInput(options), target), 'Planning target changed');
  verifyLocalBaseline(repo, target);
  const discovery = await providers(target, options).discover();
  return planDiscovery(repo, target, discovery, history, authorization);
}

async function execute(store, repo, target, options, previous) {
  const history = await planningHistory(options);
  const remote = providers(target, options);
  const { drain, onEvent } = options;
  const credentials = [options.githubToken, options.sonarToken].filter(Boolean);
  function checkDisclosure(value) {
    const json = JSON.stringify(value);
    requireValid(!credentials.some(token => json.includes(token)), 'Unsafe planning output');
  }
  checkDisclosure(target);
  if (previous) {
    const discovery = validateRecovery(previous, target);
    checkDisclosure(previous);
    await remote.verifyRemote();
    await remote.verifyAnalysis(discovery.analysis);
  }
  let checkpointRef;
  const runner = new AgentWorkflowRunner({
    durability: 'sync', maxConcurrency: 1, journal: false,
    onCheckpoint(checkpoint, context) {
      checkDisclosure(checkpoint);
      checkpointRef = store.saveCheckpoint(checkpoint, context, target);
    },
    async onEvent({ kind, nodeId, superstep }) {
      try {
        await onEvent?.({ kind, nodeId, superstep });
      } catch {
        throw new Error('Planning event handler failed');
      }
    }
  });
  function register(name, description, action) {
    runner.runtime.tools.register({ name, description, annotations: { readOnly: true }, inputSchema: { type: 'object' },
      async execute(input) {
        try {
          const output = await action(input);
          checkDisclosure(output);
          return output;
        } catch {
          // Omega persists tool errors. Never forward provider, filesystem or callback diagnostics.
          throw new Error(`Planning stage failed: ${name}`);
        }
      }
    });
  }
  register('discover', 'Verify the baseline and discover unresolved findings', remote.discover);
  // Omega adds a per-invocation callId to the registered tool arguments.
  register('plan', 'Select one eligible finding without performing repairs', ({ analysis, findings, qualityGate }) => {
    return planDiscovery(repo, target, { analysis, findings, qualityGate }, history);
  });
  const result = previous
    ? await runner.resume(workflow, { input: target, drain }, { checkpoint: previous.checkpoint, runId: previous.workflowRunId })
    : await runner.run(workflow, { input: target, drain });
  requireValid(['succeeded', 'waiting'].includes(result.status), 'Planning workflow failed');
  return { runId: store.runId, checkpoint: checkpointRef, status: result.status,
    plan: result.status === 'succeeded' ? result.output.content : null };
}

async function run(options, resume) {
  const target = targetInput(options);
  const repo = fs.realpathSync(options.repo);
  verifyLocalBaseline(repo, target);
  const { storageDir = 'runs', runId = resume ? undefined : randomUUID() } = options;
  ensureSeparateStorage(repo, storageDir);
  const store = new WorkflowPersistence(storageDir, runId, workflow);
  return store.withOwnership(() => execute(store, repo, target, options, resume ? store.loadCheckpoint() : undefined),
    { create: !resume });
}

export function planningSnapshot(storageDir, runId, target) {
  const store = new WorkflowPersistence(storageDir, runId, workflow);
  const { checkpoint, input } = store.loadCheckpoint();
  requireValid(isDeepStrictEqual(input, target) && checkpoint.phase === 'finished' && !checkpoint.nextNodeIds.length
    && checkpoint.completedNodeIds.includes('discover') && checkpoint.completedNodeIds.includes('plan'));
  const discovery = checkpoint.state.nodes.discover.content;
  validateDiscovery(discovery, target);
  return { discovery, plan: checkpoint.state.nodes.plan.content };
}

// A parent may have lost its own checkpoint after this read-only child finished.
export async function recoverPlanning(options) {
  const store = new WorkflowPersistence(options.storageDir, options.runId, workflow);
  return store.withOwnership(() => {
    const { input, checkpoint } = store.loadCheckpoint();
    requireValid(isDeepStrictEqual(targetInput(options), input) && checkpoint.phase === 'finished'
      && !checkpoint.nextNodeIds.length && checkpoint.completedNodeIds.includes('discover')
      && checkpoint.completedNodeIds.includes('plan'), 'Incomplete planning evidence');
    return checkpoint.state.nodes.plan.content;
  });
}

export const startPlanning = options => run(options, false);
export const resumePlanning = options => run(options, true);
