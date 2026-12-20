import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { fetchBranchRevision } from './github.js';
import { jsonClient, ProviderError } from './http.js';
import { candidatePath, ruleDescription } from '../workflow/planner.js';
import { readCompletedCandidate } from '../workflow/repair.js';
import { recoverVerification } from '../workflow/verification.js';
import { publicationObjects } from '../workspace/repository.js';

const repository = 'Kianiket11/DawnPR-Sandbox';
const base = 'main';
const root = `/repos/${repository}`;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const digest = value => createHash('sha256').update(value).digest('hex');
function requireState(ok, code = 'PUBLICATION_CONFLICT') {
  if (!ok) throw new ProviderError('GitHub', code, 'publication refused');
}

function passed(summary) {
  return Number.isSafeInteger(summary?.tests) && summary.tests > 0 && summary.passed === summary.tests
    && !summary.error && ['failed', 'skipped', 'todo', 'cancelled'].every(key => summary[key] === 0);
}

// Read existing records only. No workflow execution, caller-provided file contents or branch names.
async function prepare({ repo, storageDir, runId }, token) {
  const { outcome, bytes } = await readCompletedCandidate({ storageDir, runId });
  const verification = await recoverVerification({ storageDir, runId });
  const evidence = publicationEvidence(outcome, bytes, verification);
  const { selectedFinding: issue, baselineCommit, analysis } = outcome;
  const { branch } = evidence;
  const identity = branch.slice('dawnpr/repair-'.length);
  const objects = publicationObjects(realpathSync(repo), outcome, bytes);
  const title = `Repair ${issue.rule} (${issue.issueKey})`;
  const body = [title, `Source: \`${objects.path}\``, `Baseline: \`${baselineCommit}\``,
    `Patch SHA-256: \`${verification.patchSha256}\``,
    `Regression: ${verification.baseline.passed} baseline and ${verification.candidate.passed} candidate tests passed.`,
    `Repair run: \`${runId}\``, `Verification run: \`${verification.verificationRunId}\``,
    '**Human review required.** Semantic correctness and SonarQube resolution are unverified.'].join('\n\n');
  requireState(!objects.content.includes(token) && !body.includes(token) && !branch.includes(token), 'UNSAFE_CONTENT');
  // Stable metadata makes unattached Git objects content-addressed across explicit reconciliation calls.
  const author = { name: 'DawnPR', email: 'dawnpr@example.invalid', date: analysis.timestamp };
  const commit = { message: `${title}\n\nDawnPR: ${identity}`, tree: objects.tree, parents: [baselineCommit], author, committer: author };
  return { objects, branch, baselineCommit, commit, pull: { title, body, head: branch, base }, evidence };
}

export function publicationEvidence(outcome, bytes, verification) {
  const { runId, selectedFinding: issue, baselineCommit, analysis, projectKey } = outcome;
  requireState(outcome.repository === repository && outcome.branch === base && sha(baselineCommit)
    && projectKey === 'Kianiket11_DawnPR-Sandbox' && analysis.revision === baselineCommit
    && new Date(analysis.timestamp).toISOString() === analysis.timestamp
    && Number.isSafeInteger(issue.line) && issue.line > 0 && ['OPEN', 'CONFIRMED', 'REOPENED'].includes(issue.status)
    && issue.branch === base && issue.projectKey === projectKey && /^[\w-]{1,200}$/.test(issue.issueKey)
    && ruleDescription(issue.rule) && candidatePath(issue.filePath) && !issue.filePath.includes('`')
    && isDeepStrictEqual(outcome.allowedPaths, [issue.filePath]), 'INVALID_EVIDENCE');
  requireState(verification.schemaVersion === 1 && verification.status === 'regression_passed'
    && verification.cleanup?.baseline === 'completed' && verification.cleanup.candidate === 'completed'
    && verification.repository === repository && verification.baselineCommit === baselineCommit
    && verification.patchSha256 === digest(bytes) && verification.reasons.length === 0
    && isDeepStrictEqual(verification.analysis, analysis) && isDeepStrictEqual(verification.selectedFinding, issue)
    && isDeepStrictEqual(verification.policy, outcome.policy) && passed(verification.baseline) && passed(verification.candidate)
    && verification.baseline.tests === verification.candidate.tests
    && /^[a-f0-9]{64}$/.test(verification.baseline.suite)
    && verification.baseline.suite === verification.candidate.suite, 'INVALID_EVIDENCE');
  const identity = digest(JSON.stringify([repository, runId, outcome.attemptId, baselineCommit, verification.patchSha256]));
  return { repository, branch: `dawnpr/repair-${identity}`, baselineCommit, repairRunId: runId, attemptId: outcome.attemptId,
    verificationRunId: verification.verificationRunId, patchSha256: verification.patchSha256,
    finding: { issueKey: issue.issueKey, rule: issue.rule, filePath: issue.filePath, line: issue.line } };
}

function transport(options) {
  const request = jsonClient('GitHub', { ...options, host: 'https://api.github.com' });
  return {
    get: (path, params) => request(root + path, params),
    async write(path, body, method = 'POST') {
      try {
        return await request(root + path, {}, { method, body });
      } catch (error) {
        // Never replay a write on response loss, timeout or server failure.
        if (/^HTTP_4\d\d$/.test(error.code) && error.code !== 'HTTP_408') throw error;
        throw new ProviderError('GitHub', 'AMBIGUOUS_WRITE', 'reconcile publication before continuing');
      }
    }
  };
}

function refSha(data, branch) {
  requireState(data?.ref === `refs/heads/${branch}` && data.object?.type === 'commit' && sha(data.object.sha));
  return data.object.sha;
}

async function head(api, branch) {
  try {
    return refSha(await api.get(`/git/ref/heads/${branch}`), branch);
  } catch (error) {
    if (error.code === 'HTTP_404') return null;
    throw error;
  }
}

function validatePull(data, pull, revision) {
  requireState(data?.state === 'open' && Number.isSafeInteger(data.number) && data.number > 0
    && data.head?.repo?.full_name === repository && data.head.ref === pull.head && data.head.sha === revision
    && data.base?.repo?.full_name === repository && data.base.ref === base
    && data.title === pull.title && data.body === pull.body);
  return data.number;
}

async function findPull(api, branch) {
  const pulls = await api.get('/pulls', { state: 'all', head: `Kianiket11:${branch}`, per_page: 2 });
  requireState(Array.isArray(pulls) && pulls.length <= 1 && (!pulls.length || pulls[0]?.number));
  return pulls[0];
}

async function checkCommit(api, revision, expected) {
  const actual = await api.get(`/git/commits/${revision}`);
  requireState(actual?.sha === revision && actual.message === expected.message && actual.tree?.sha === expected.tree
    && actual.parents?.length === 1 && actual.parents[0].sha === expected.parents[0]);
}

async function advance(api, publication, checkBase) {
  const { objects, branch, baselineCommit, commit } = publication;
  const blob = await api.write('/git/blobs', { encoding: 'base64', content: objects.content.toString('base64') });
  requireState(blob?.sha === objects.oid, 'AMBIGUOUS_WRITE');
  const entry = { path: objects.path, mode: objects.mode, type: 'blob', sha: blob.sha };
  const tree = await api.write('/git/trees', { base_tree: objects.baseTree, tree: [entry] });
  requireState(tree?.sha === objects.tree, 'AMBIGUOUS_WRITE');
  const created = await api.write('/git/commits', commit);
  requireState(sha(created?.sha), 'AMBIGUOUS_WRITE');
  await checkCommit(api, created.sha, commit);
  await checkBase();
  requireState(await head(api, branch) === baselineCommit);
  const updated = await api.write(`/git/refs/heads/${branch}`, { sha: created.sha, force: false }, 'PATCH');
  requireState(refSha(updated, branch) === created.sha);
  return created.sha;
}

/** Publish an existing verified repair only. Explicit subsequent calls reconcile remote state first. */
export async function publishRepair(options) {
  const session = await preparePublication(options);
  return session.publish();
}

export async function preparePublication(options) {
  const { token, fetchImpl, signal, timeout } = options;
  const allowed = ['repo', 'repository', 'runId', 'storageDir', 'branch', 'token', 'fetchImpl', 'signal', 'timeout'];
  requireState(typeof token === 'string' && /^[\x21-\x7e]+$/.test(token), 'AUTH_REQUIRED');
  requireState(options.repository === repository && (options.branch ?? base) === base
    && Object.keys(options).every(key => allowed.includes(key)), 'INVALID_TARGET');
  const connection = { token, fetchImpl, signal, timeout };
  const api = transport(connection);
  let publication;
  try {
    publication = await prepare(options, token);
  } catch {
    throw new ProviderError('GitHub', 'INVALID_EVIDENCE', 'approved evidence required');
  }
  const { baselineCommit, branch, commit, pull, evidence } = publication;
  async function checkBase() {
    const revision = await fetchBranchRevision({ repository, branch: base, ...connection });
    requireState(revision === baselineCommit, 'STALE_BASELINE');
  }
  async function confirm() {
    await checkBase();
    const revision = await head(api, branch);
    requireState(revision && revision !== baselineCommit);
    await checkCommit(api, revision, commit);
    const existing = await findPull(api, branch);
    const pullNumber = validatePull(existing, pull, revision);
    requireState(await head(api, branch) === revision);
    await checkBase();
    return { commit: revision, pullNumber, pullUrl: `https://github.com/${repository}/pull/${pullNumber}` };
  }
  return { evidence, checkBase, confirm, publish: () => publish(api, publication, checkBase) };
}

async function publish(api, publication, checkBase) {
  const { baselineCommit, branch, commit, pull } = publication;
  await checkBase();
  let revision = await head(api, branch);
  const prior = await findPull(api, branch);
  if (!revision || revision === baselineCommit) {
    requireState(!prior);
    if (!revision) {
      const created = await api.write('/git/refs', { ref: `refs/heads/${branch}`, sha: baselineCommit });
      requireState(refSha(created, branch) === baselineCommit);
    }
    revision = await advance(api, publication, checkBase);
  } else {
    await checkCommit(api, revision, commit);
  }
  await checkBase();
  requireState(await head(api, branch) === revision);
  const existing = await findPull(api, branch);
  requireState(!prior || prior.number === existing?.number);
  const result = existing ?? await api.write('/pulls', pull);
  await checkBase();
  requireState(await head(api, branch) === revision);
  return { repository, branch, baselineCommit, commit: revision, pullNumber: validatePull(result, pull, revision),
    reused: Boolean(existing), humanReviewRequired: true };
}