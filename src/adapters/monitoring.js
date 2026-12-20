import { jsonClient } from './http.js';
import { existingHistory } from '../workflow/history.js';
import { publicationSnapshot } from '../workflow/publishing.js';

const repository = 'Kianiket11/DawnPR-Sandbox';
const projectKey = 'Kianiket11_DawnPR-Sandbox';
const root = `/repos/${repository}`;
const maxTargets = 8;
const ciWorkflow = '.github/workflows/build.yml'; 
const positive = n => Number.isSafeInteger(n) && n > 0;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const outcome = (status, reason) => ({ status, reason });
const unknown = reason => outcome('unverified', reason);  
const stale = reason => outcome('stale', reason);
const unavailable = reason => outcome('unavailable', reason);

function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(value)
    || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

const conclusions = new Map([['success', 'passed'], ['failure', 'failed'], ['timed_out', 'failed'],
  ['cancelled', 'cancelled'], ['action_required', 'pending'], ['neutral', 'unverified'],
  ['skipped', 'unverified'], ['stale', 'stale'], ['startup_failure', 'failed']]);
const pending = new Set(['queued', 'in_progress', 'requested', 'waiting', 'pending']);

function actions(page, target) {
  const runs = page?.workflow_runs;
  if (!Array.isArray(runs) || runs.length > 100 || page.total_count !== runs.length) return unknown('INCOMPLETE_PAGE');
  if (!runs.length) return outcome('pending', 'NO_RUNS');
  const latest = new Map();
  const attempts = new Set();
  let mismatched = false;
  for (const run of runs) {
    if (run?.path !== ciWorkflow) continue;
    if (run?.repository?.full_name !== repository || run.head_repository?.full_name !== repository
      || run.head_branch !== target.branch || run.head_sha !== target.commit || run.event !== 'pull_request'
      || !Array.isArray(run.pull_requests) || !run.pull_requests.some(pr => pr?.number === target.pullNumber
        && (!pr.head || (pr.head.sha === target.commit && pr.head.ref === target.branch))
        && (!pr.base || pr.base.ref === 'main'))) {
      mismatched ||= sha(run?.head_sha) && run.head_sha !== target.commit;
      continue;
    }
    if (![run.id, run.workflow_id, run.run_number, run.run_attempt].every(positive)) return unknown('INVALID_RUN');
    const key = `${run.workflow_id}:${run.run_number}:${run.run_attempt}`;
    if (attempts.has(key)) return unknown('DUPLICATE_RUN');
    attempts.add(key);
    const previous = latest.get(run.workflow_id);
    // Run numbers are per workflow. A rerun increments attempt, not run number.
    if (previous && (previous.run_number > run.run_number || (previous.run_number === run.run_number
      && previous.run_attempt > run.run_attempt))) continue;
    latest.set(run.workflow_id, run);
  }
  if (!latest.size) return mismatched ? stale('HEAD_MISMATCH') : unknown('NO_ASSOCIATED_RUN');
  if (latest.size > 8) return unknown('WORKFLOW_LIMIT');
  const workflows = [...latest.values()].sort((a, b) => a.workflow_id - b.workflow_id).map(run => {
    const complete = run.status === 'completed' && conclusions.has(run.conclusion);
    const status = complete ? conclusions.get(run.conclusion) : pending.has(run.status) ? 'pending' : 'unverified';
    return { workflowId: run.workflow_id, runId: run.id, runNumber: run.run_number, attempt: run.run_attempt, status,
      runStatus: pending.has(run.status) || run.status === 'completed' ? run.status : null,
      conclusion: complete ? run.conclusion : null, updatedAt: timestamp(run.updated_at),
      url: `https://github.com/${repository}/actions/runs/${run.id}` };
  });
  const status = ['failed', 'cancelled', 'stale', 'unverified', 'pending', 'passed']
    .find(value => workflows.some(workflow => workflow.status === value));
  return { status, workflows };
}

function qualityGate(data, target) {
  const gate = data?.projectStatus;
  if (!gate || !['OK', 'ERROR', 'WARN', 'NONE'].includes(gate.status)) return unknown('MISSING_GATE');
  // The request is scoped to the PR. Never borrow a revision from main or a separate latest-analysis call.
  for (const source of [data, gate]) {
    if ((source.projectKey !== undefined && source.projectKey !== projectKey)
      || (source.pullRequest !== undefined && String(source.pullRequest) !== String(target.pullNumber))
      || (source.branch !== undefined && source.branch !== target.branch)) return stale('ANALYSIS_TARGET');
    if (source.revision != null && source.revision !== target.commit) return stale('ANALYSIS_REVISION');
  }
  if (!sha(gate.revision ?? data.revision)) return { ...unknown('NO_REVISION'), gateStatus: gate.status };
  const status = { OK: 'passed', ERROR: 'failed', WARN: 'unverified', NONE: 'unverified' }[gate.status];
  return { status, gateStatus: gate.status, revision: target.commit, analysisAt: timestamp(gate.analysisDate) };
}

function blocked({ signal, now, deadline, limited }) {
  if (signal?.aborted) return outcome('cancelled', 'ABORTED');
  if (now() >= deadline) return unavailable('DEADLINE');
  if (limited()) return outcome('rate_limited', 'BACKOFF');
}

async function read(options, service, path, params, normalize) {
  const stop = blocked(options);
  if (stop) return stop;
  const { fetchImpl, signal, env, deadline, now } = options;
  const github = service === 'GitHub';
  try {
    const get = jsonClient(service, { fetchImpl, signal, timeout: Math.min(10000, deadline - now()),
      host: github ? 'https://api.github.com' : 'https://sonarcloud.io',
      token: github ? env.GITHUB_TOKEN : env.SONARQUBE_TOKEN });
    return normalize(await get(path, params));
  } catch (error) {
    if (error.code === 'HTTP_429' || options.limited()) return outcome('rate_limited', 'PROVIDER_LIMIT');
    if (signal?.aborted) return outcome('cancelled', 'ABORTED');
    if (error.code === 'HTTP_404') return unavailable('NOT_FOUND');
    if (error.code === 'TIMEOUT') return unavailable('TIMEOUT');
    return unavailable(error.code === 'NETWORK' ? 'TRANSPORT' : 'PROVIDER_ERROR');
  }
}

function pull(data, target) {
  if (data?.number !== target.pullNumber || data.base?.repo?.full_name !== repository || data.base.ref !== 'main'
    || data.head?.repo?.full_name !== repository || data.head.ref !== target.branch) return stale('PR_IDENTITY');
  if (!['open', 'closed'].includes(data.state) || typeof data.merged !== 'boolean'
    || (data.merged && data.state !== 'closed')) return unknown('PR_STATE');
  const state = data.merged ? 'merged' : data.state;
  if (!sha(data.head.sha)) return { state, ...unknown('NO_HEAD') };
  return { state, headSha: data.head.sha, ...(data.head.sha === target.commit ? { status: 'verified' } : stale('HEAD_CHANGED')) };
}

async function observe(target, options) {
  const { pullNumber, commit, publicationRunId } = target;
  const pr = await read(options, 'GitHub', `${root}/pulls/${pullNumber}`, {}, data => pull(data, target));
  const verified = pr.status === 'verified';
  const skipped = outcome(pr.status, pr.reason);
  const github = verified ? await read(options, 'GitHub', `${root}/actions/runs`,
    { event: 'pull_request', head_sha: commit, per_page: 100 }, page => actions(page, target)) : skipped;
  const sonar = verified ? await read(options, 'SonarQube', '/api/qualitygates/project_status',
    { projectKey, pullRequest: String(pullNumber) }, data => qualityGate(data, target)) : skipped;
  return { repository, projectKey, publicationRunId, pullNumber, pullUrl: target.pullUrl, expectedCommit: commit,
    headBranch: target.branch,
    observedAt: new Date(options.now()).toISOString(), pr, github, sonar, mainResolution: 'unverified' };
}

// No caller-supplied PR identities. Revalidate local evidence before contacting either fixed host.
export async function monitorPublications(options) {
  const { storageDir, alreadyObserved, onObservation } = options;
  const rows = existingHistory(storageDir)?.published() ?? [];
  const targets = new Map();
  for (const row of rows) {
    if (row.repository !== repository || row.projectKey !== projectKey || row.branch !== 'main') continue;
    // Two different publication identities claiming one PR cannot both be authoritative.
    targets.set(row.pullNumber, targets.has(row.pullNumber) ? null : row);
  }
  const omitted = Math.max(0, targets.size - maxTargets);
  let invalid = 0, skipped = omitted;
  const gaps = omitted ? { TARGET_LIMIT: omitted } : {};
  for (const row of [...targets.values()].slice(0, maxTargets)) {
    if (!row) { invalid++; continue; }
    if (alreadyObserved(row.publicationRunId)) continue;
    const stop = blocked(options);
    if (stop) {
      skipped++;
      gaps[stop.reason] = (gaps[stop.reason] ?? 0) + 1;
      continue;
    }
    let record;
    try {
      ({ record } = publicationSnapshot(storageDir, row.publicationRunId));
    } catch { invalid++; continue; }
    if (record.repository !== repository || record.pullNumber !== row.pullNumber || record.pullUrl !== row.pullUrl
      || record.repairRunId !== row.repairRunId || record.attemptId !== row.attemptId) {
      invalid++;
      continue;
    }
    onObservation(await observe(record, options));
  }
  if (invalid) gaps.INVALID_EVIDENCE = invalid;
  return { targets: targets.size, invalid, skipped, gaps };
}
