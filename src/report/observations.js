import { check, integer, oneOf, same, time } from './evidence.js';

const statuses = ['failed', 'cancelled', 'stale', 'unverified', 'pending', 'passed', 'unavailable', 'rate_limited'];
const conclusions = new Map([['success', 'passed'], ['failure', 'failed'], ['timed_out', 'failed'],
  ['cancelled', 'cancelled'], ['action_required', 'pending'], ['neutral', 'unverified'],
  ['skipped', 'unverified'], ['stale', 'stale'], ['startup_failure', 'failed']]);

function actions(github, repository) {
  const status = oneOf(github.status, statuses);
  if (!github.workflows) {
    check(!['passed', 'failed'].includes(status));
    return { status, workflows: null };
  }
  check(Array.isArray(github.workflows) && github.workflows.length <= 8);
  let previous = 0;
  const workflows = github.workflows.map(run => {
    const workflowId = integer(run.workflowId, previous + 1);
    previous = workflowId;
    const runId = integer(run.runId, 1);
    const url = `https://github.com/${repository}/actions/runs/${runId}`;
    check(run.url === url);
    oneOf(run.runStatus, ['queued', 'in_progress', 'requested', 'waiting', 'pending', 'completed', null]);
    const expected = run.runStatus === 'completed' ? conclusions.get(run.conclusion) ?? 'unverified'
      : run.runStatus === null ? 'unverified' : 'pending';
    check(run.status === expected && (run.conclusion === null || (run.runStatus === 'completed' && conclusions.has(run.conclusion))));
    if (run.updatedAt !== null) time(run.updatedAt);
    return { workflowId, runId, attempt: integer(run.attempt, 1), runNumber: integer(run.runNumber, 1),
      status: expected, conclusion: run.conclusion, updatedAt: run.updatedAt, url };
  });
  check(statuses.find(key => workflows.some(run => run.status === key)) === status);
  return { status, workflows };
}

function gate(sonar, commit) {
  const status = oneOf(sonar.status, statuses);
  const gateStatus = oneOf(sonar.gateStatus ?? null, [null, 'OK', 'ERROR', 'NONE', 'WARN']);
  if (sonar.revision !== undefined) {
    check(sonar.revision === commit && status === ({ OK: 'passed', ERROR: 'failed', NONE: 'unverified', WARN: 'unverified' })[gateStatus]);
  } else check(!['passed', 'failed'].includes(status));
  if (sonar.analysisAt != null) time(sonar.analysisAt);
  return { status, gateStatus, revision: sonar.revision ?? null, analysisAt: sonar.analysisAt ?? null };
}

export function observations(state, readers, warnings) {
  const { repository, projectKey } = state.config.target;
  const byNumber = new Map();
  const counts = { github: {}, sonar: {}, observations: 0, invalid: 0, skipped: 0 };
  let latest = [];
  function register(id, origin) {
    const record = readers.publication(id);
    const { commit, pullNumber, pullUrl } = record;
    if (!byNumber.has(pullNumber)) {
      byNumber.set(pullNumber, { publicationRunId: id, origin, pullNumber, pullUrl, commit, humanReviewRequired: true,
        mainResolution: 'unverified', sonarUrl: `https://sonarcloud.io/dashboard?id=${projectKey}&pullRequest=${pullNumber}`,
        observations: 0, latest: null });
    }
    const entry = byNumber.get(pullNumber);
    check(entry.publicationRunId === id && (origin !== 'session' || entry.origin === 'session'));
    return entry;
  }
  function observe(event) {
    const { timestamp, scheduleRunId, elapsedMs, type, wakeGap, ...raw } = event;
    const { publicationRunId, pr, github, sonar, observedAt } = raw;
    const entry = register(publicationRunId, 'historical');
    check(event.repository === repository && event.projectKey === projectKey && entry.pullNumber === event.pullNumber
      && event.pullUrl === entry.pullUrl && event.expectedCommit === entry.commit && event.mainResolution === 'unverified'
      && event.headBranch === readers.publication(publicationRunId).branch && time(observedAt) <= time(timestamp)
      && time(observedAt) >= state.startedAt);
    const status = oneOf(pr.status, ['verified', 'stale', 'unverified', 'cancelled', 'unavailable', 'rate_limited']);
    const prState = oneOf(pr.state ?? null, [null, 'open', 'closed', 'merged']);
    if (status === 'verified') check(prState && pr.headSha === entry.commit);
    else {
      check(github.status === status && sonar.status === status && !github.workflows && !sonar.revision);
      if (pr.headSha !== undefined) check(status === 'stale' && typeof pr.headSha === 'string'
        && /^[a-f0-9]{40}$/.test(pr.headSha) && pr.headSha !== entry.commit);
    }
    const previous = latest.find(item => item.publicationRunId === publicationRunId);
    same(event.intervalMs, previous ? time(observedAt) - time(previous.observedAt) : null);
    if (event.intervalMs !== null) {
      integer(event.intervalMs);
      counts.maxIntervalMs = Math.max(counts.maxIntervalMs ?? 0, event.intervalMs);
    }
    latest = [raw, ...latest.filter(item => item.pullNumber !== event.pullNumber)].slice(0, 8);
    entry.latest = { observedAt, pr: { status, state: prState }, github: actions(github, repository), sonar: gate(sonar, entry.commit) };
    entry.observations++;
    counts.observations++;
    for (const service of ['github', 'sonar']) {
      const key = entry.latest[service].status;
      counts[service][key] = (counts[service][key] ?? 0) + 1;
    }
    return { pullNumber: entry.pullNumber, ...entry.latest };
  }
  function finish() {
    for (const [key, value] of Object.entries(counts)) same(value, state.monitoring[key]);
    same(latest, state.monitoring.latest);
    same(counts.maxIntervalMs, state.monitoring.maxIntervalMs);
    const publications = [...byNumber.values()].sort((a, b) => a.pullNumber - b.pullNumber);
    check(publications.filter(p => p.origin === 'session').length === state.publications);
    if (counts.invalid || counts.skipped || state.monitoring.pending) warnings.add('MONITORING_GAPS');
    for (const item of publications) {
      if (item.latest?.github.status !== 'passed') warnings.add('CHECK_GITHUB_ACTIONS');
      if (item.latest?.sonar.status !== 'passed') warnings.add('CHECK_PR_QUALITY_GATE');
    }
    return publications;
  }
  return { register, observe, finish, counts };
}
