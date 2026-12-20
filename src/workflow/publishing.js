import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AgentWorkflowRunner } from '@future-agi/omega-core';
import { preparePublication, publicationEvidence } from '../adapters/publishing.js';
import { candidateSnapshot } from './repair.js';
import { verificationSnapshot } from './verification.js';
import { existingHistory } from './history.js';
import { ensureSeparateStorage } from './planning.js';
import { WorkflowPersistence } from './persistence.js';

const stages = ['validate', 'intent', 'publish', 'confirm', 'finalize'];
const workflow = {
  id: 'dawnpr-github-publication', version: '1.0.0', name: 'Publish verified repair for review',
  entryNodeIds: ['validate'], outputNodeId: 'finalize',
  nodes: stages.map((tool, i) => ({ id: tool, kind: 'tool', config: {
    tool, inputFrom: i ? `nodes.${stages[i - 1]}.content` : 'input'
  } })),
  edges: stages.slice(1).map((target, i) => ({ id: `to-${target}`, source: stages[i], target, kind: 'next' }))
};

function uncertain(input) {
  return { ...input, status: 'reconciliation_required' };
}

function priorIntent(store, input) {
  // The first intent stays authoritative even if a later read-only lookup failed.
  const { checkpoint, input: saved } = store.loadCheckpoint(2);
  const intent = checkpoint.state.nodes.intent;
  if (!isDeepStrictEqual(input, saved) || !isDeepStrictEqual(checkpoint.nextNodeIds, ['publish'])
    || !intent?.ok || !checkpoint.state.steps.some(step =>
    step.nodeId === 'intent' && step.status === 'succeeded' && isDeepStrictEqual(step.output, intent))) {
    throw new Error('Missing durable intent');
  }
  return intent.content;
}

// Offline import never takes workflow ownership: even creating a lock sidecar would alter old storage.
export function publicationSnapshot(storageDir, publicationRunId) {
  const store = new WorkflowPersistence(storageDir, publicationRunId, workflow);
  const { checkpoint, input } = store.loadCheckpoint();
  const runId = input.repairRunId;
  const expected = { publicationRunId, repairRunId: runId };
  const { outcome, bytes } = candidateSnapshot(storageDir, runId);
  const verification = verificationSnapshot(storageDir, runId);
  const evidence = publicationEvidence(outcome, bytes, verification);
  const intent = { ...expected, ...evidence };
  const { nodes } = checkpoint.state;
  const { commit, pullNumber, pullUrl } = nodes.confirm.content;
  const record = { schemaVersion: 1, ...intent, commit, pullNumber, pullUrl,
    status: 'published', humanReviewRequired: true };
  if (publicationRunId !== `publish-${createHash('sha256').update(runId).digest('hex')}`
    || checkpoint.phase !== 'finished' || checkpoint.nextNodeIds.length
    || !stages.every(stage => checkpoint.completedNodeIds.includes(stage))
    || !isDeepStrictEqual(input, expected) || !isDeepStrictEqual(priorIntent(store, expected), intent)
    || !isDeepStrictEqual(nodes.intent.content, intent) || !isDeepStrictEqual(nodes.validate.content, evidence)
    || !isDeepStrictEqual(nodes.finalize.content, record) || !/^[a-f0-9]{40}$/.test(commit)
    || commit === outcome.baselineCommit) throw new Error('Invalid publication evidence');
  const path = join(store.dir, 'publication.json');
  const stat = fs.lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || (stat.mode & 0o077)
    || !isDeepStrictEqual(JSON.parse(fs.readFileSync(path, 'utf8')), record)) throw new Error('Invalid publication record');
  return { outcome, record };
}

function finalize(store, record) {
  const path = join(store.dir, 'publication.json');
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) store.savePublication(record);
  else if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 || (stat.mode & 0o077)
    || !isDeepStrictEqual(JSON.parse(fs.readFileSync(path, 'utf8')), record)) {
    throw new Error('Conflicting publication record');
  }
  return record;
}

// Only a newly created directory can authorize writes. All later runs reconstruct
// and compare the intent, then observe GitHub without resuming a side effect.
async function run(store, request, recovering) {
  const input = { publicationRunId: store.runId, repairRunId: request.runId };
  let session, expected, confirmed, result;
  let intentSaved = false;
  let attempted = false;
  const protect = value => {
    if (JSON.stringify(value).includes(request.token)) throw new Error('Sensitive publication data');
    return value;
  };
  const actions = {
    async validate() {
      session = await preparePublication(request);
      await session.checkBase();
      return session.evidence;
    },
    intent() {
      const intent = { ...input, ...session.evidence };
      if (recovering && !isDeepStrictEqual(expected, intent)) throw new Error('Changed evidence');
      return intent;
    },
    async publish() {
      if (!intentSaved || attempted) throw new Error('Invalid publication transition');
      if (recovering) return { readOnly: true };
      attempted = true;
      try {
        result = await session.publish();
        return { commit: result.commit, pullNumber: result.pullNumber };
      } catch {
        // Even a lost POST response can mean that the PR exists. No second write.
        return { uncertain: true };
      }
    },
    async confirm() {
      confirmed = await session.confirm();
      if (result && (result.commit !== confirmed.commit || result.pullNumber !== confirmed.pullNumber)) {
        throw new Error('Remote publication changed');
      }
      return confirmed;
    },
    finalize() {
      const record = protect({ schemaVersion: 1, ...input, ...session.evidence, ...confirmed,
        status: 'published', humanReviewRequired: true });
      return finalize(store, record);
    }
  };
  try {
    protect(input);
    if (recovering) expected = priorIntent(store, input);
    const runner = new AgentWorkflowRunner({ durability: 'sync', maxConcurrency: 1, journal: false,
      onCheckpoint(checkpoint, context) {
        store.saveCheckpoint(protect(checkpoint), context, input);
        if (checkpoint.completedNodeIds.includes('intent') && checkpoint.nextNodeIds.includes('publish')) intentSaved = true;
      }
    });
    for (const name of stages) {
      runner.runtime.tools.register({ name, description: `GitHub publication: ${name}`, inputSchema: { type: 'object' },
        annotations: { readOnly: name !== 'finalize' && (recovering || name !== 'publish') },
        async execute() {
          try { return protect(await actions[name]()); }
          catch { throw new Error(`Publication stage failed: ${name}`); }
        }
      });
    }
    const completed = await runner.run(workflow, { input });
    if (completed.status === 'succeeded') return completed.output.content;
  } catch {
    // Never propagate filesystem, transport or workflow diagnostics containing secrets.
  }
  return recovering || attempted ? uncertain(input) : { ...input, status: 'rejected' };
}

export async function publicationStatus({
  repo, runId, storageDir = 'runs',
  env = process.env, timeout = 15000,
  fetchImpl, signal
}) {
  const token = env.GITHUB_TOKEN;
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)
    || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300000) {
    throw new Error('Invalid publication request');
  }

  const source = fs.realpathSync(repo);
  ensureSeparateStorage(source, storageDir);

  const repair = new WorkflowPersistence(storageDir, runId, workflow);
  const id = createHash('sha256').update(repair.runId).digest('hex');
  const store = new WorkflowPersistence(storageDir, `publish-${id}`, workflow);

  if (runId.includes(token) || store.runId.includes(token)) {
    throw new Error('Invalid publication identity');
  }

  const input = {
    publicationRunId: store.runId,
    repairRunId: runId
  };

  if (!fs.existsSync(store.dir)) {
    return { ...input, status: 'not_started' };
  }

  return store.withOwnership(async () => {
    try {
      const expected = priorIntent(store, input);
      const session = await preparePublication({
        repo: source,
        repository: 'Kianiket11/DawnPR-Sandbox',
        runId, storageDir, token, timeout, fetchImpl, signal
      });

      if (!isDeepStrictEqual(expected, { ...input, ...session.evidence })) {
        return uncertain(input);
      }

      const confirmed = await session.confirm();

      return {
        ...input,
        ...confirmed,
        status: 'remote_confirmed',
        humanReviewRequired: true
      };
    } catch {
      return uncertain(input);
    }
  });
}

export async function startPublication({ repo, runId, storageDir = 'runs', execute, env = process.env, recoverOnly = false,
  timeout = 15000, fetchImpl, signal, repository = 'Kianiket11/DawnPR-Sandbox' }) {
  const token = env.GITHUB_TOKEN;
  if (execute !== true || typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)
    || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300000) throw new Error('Invalid publication request');
  const source = fs.realpathSync(repo);
  ensureSeparateStorage(source, storageDir);
  const repair = new WorkflowPersistence(storageDir, runId, workflow);
  const id = createHash('sha256').update(repair.runId).digest('hex');
  const store = new WorkflowPersistence(storageDir, `publish-${id}`, workflow);
  if (runId.includes(token) || store.runId.includes(token)) throw new Error('Invalid publication identity');
  const request = { repo: source, repository, runId, storageDir, token, timeout, fetchImpl, signal };
  const history = existingHistory(storageDir);
  const owner = history?.get(runId);
  const recovering = fs.existsSync(store.dir);
  if (!recovering && (recoverOnly || (owner && owner.status !== 'verified'))) {
    return uncertain({ publicationRunId: store.runId, repairRunId: runId });
  }

  if (!recovering) {
    try {
      const session = await preparePublication(request);
      await session.checkBase();
    } catch {
      return {
        publicationRunId: store.runId,
        repairRunId: runId,
        status: 'rejected'
      };
    }
  }

  return store.withOwnership(
    async () => {
      const result = await run(store, request, recovering);
      if (owner?.status === 'verified' && result.status !== 'rejected') history.transition(owner, result.status, result);
      return result;
    },
    { create: !recovering }
  );
}