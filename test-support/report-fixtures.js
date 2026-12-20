// Synthetic, sanitized fixtures only. Derive counters and observations from one cycle sequence.
import { createHash } from 'node:crypto';

const repository = 'example-org/demo-repo';
const projectKey = 'example-org_demo-repo';
const digest = value => createHash('sha256').update(value).digest('hex');
const stamp = minute => new Date(Date.UTC(2031, 2, 4, 1, minute)).toISOString();
const suite = passed => ({ durationMs: 120, tests: 9, passed, failed: 9 - passed, skipped: 0, todo: 0, cancelled: 0 });
const sessionId = 'demo-run-1';

export function cycleFor(i, over = {}, session = sessionId) {
  const runId = `cycle-${digest(`${session}:${i - 1}`)}`;
  const repairRunId = `repair-${digest(runId)}`;
  return { runId, planningRunId: `plan-${digest(runId)}`, repairRunId,
    verificationRunId: `verify-${digest(repairRunId)}`, publicationRunId: `publish-${digest(repairRunId)}`,
    status: 'published', stages: { history: 'ready', planning: 'planned', repair: 'candidate',
      verification: 'regression_passed', publication: 'published' },
    discovery: { discovered: 6, eligible: 4, excluded: 2, historyExcluded: 1 },
    finding: { issueKey: `ISSUE-${i}`, rule: 'javascript:S3923' }, repairAuthorized: true,
    semanticReview: 'unverified', regression: { baseline: suite(9), candidate: suite(9) }, ...over };
}

export const workflow = (runId = 4242, status = 'passed', minute = 6) => ({ workflowId: 3, runId,
  runNumber: runId, attempt: 1, status, conclusion: status === 'passed' ? 'success' : 'failure',
  updatedAt: stamp(minute), url: `https://github.com/${repository}/actions/runs/${runId}` });

export function publication(n, over = {}) {
  const commit = digest(`demo-commit-${n}`).slice(0, 40);
  return { publicationRunId: cycleFor(n === 11 ? 1 : n).publicationRunId, origin: 'session', pullNumber: n,
    pullUrl: `https://github.com/${repository}/pull/${n}`, commit, humanReviewRequired: true, mainResolution: 'unverified',
    sonarUrl: `https://sonarcloud.io/dashboard?id=${projectKey}&pullRequest=${n}`, observations: 1,
    latest: { observedAt: stamp(7), pr: { status: 'verified', state: 'open' },
      github: { status: 'passed', workflows: [workflow(4000 + n)] },
      sonar: { status: 'passed', gateStatus: 'OK', revision: commit, analysisAt: stamp(6) } }, ...over };
}

function scenario(runId, sequence, historical = [], incomplete = false) {
  const timeline = [], cycles = [], publications = [];
  const monitoring = { github: {}, sonar: {}, observations: 0, invalid: 0, skipped: 0 };
  const repairs = { attempted: 0, rejected: 0, failed: 0, candidates: 0, verified: 0 };
  const maxAttempts = sequence.filter(step => !['empty', 'monitor'].includes(step)).length;
  const ambiguous = sequence.includes('reconciliation_required');
  const unknown = ambiguous || runId === 'demo-failure';
  const decision = () => repairs.attempted >= maxAttempts ? 'ATTEMPT_LIMIT' : null;
  const event = (minute, type, cycleRunId, fields = {}) => timeline.push({ timestamp: stamp(minute),
    elapsedMs: minute * 60000, type, cycleRunId, ...fields });
  event(0, 'started', null);
  for (const n of historical) publications.push(publication(n, { origin: 'historical', observations: 0,
    publicationRunId: cycleFor(n, {}, 'demo-prior').publicationRunId }));
  for (const [index, step] of sequence.entries()) {
    const start = index * 10;
    const empty = step === 'empty';
    const attempted = !empty && step !== 'monitor';
    const published = Number.isInteger(step);
    const candidate = published || step === 'regression_failed';
    const status = published ? 'published' : empty ? 'no_eligible_findings' : step === 'monitor' ? 'planned'
      : candidate ? 'rejected' : step;
    const discovered = runId === 'demo-empty' ? 0 : 6;
    const eligible = empty ? 0 : Math.max(1, maxAttempts - repairs.attempted);
    const cycle = cycleFor(index + 1, { status, repairAuthorized: attempted,
      discovery: { discovered, eligible, excluded: discovered - eligible, historyExcluded: repairs.attempted },
      finding: empty ? null : { issueKey: `ISSUE-${index + 1}`, rule: 'javascript:S3923' },
      stages: { history: 'ready', planning: empty ? status : 'planned', repair: candidate ? 'candidate' : attempted ? step : 'skipped',
        verification: published ? 'regression_passed' : candidate ? 'rejected' : 'skipped', publication: published ? 'published' : 'skipped' },
      regression: { baseline: candidate ? suite(9) : null, candidate: candidate ? suite(published ? 9 : 7) : null } }, runId);
    cycles.push(cycle);
    const id = cycle.runId;
    event(start, 'cycle_intent', id, { budgetDecision: decision() ?? 'ALLOW' });
    const stage = (minute, name) => event(minute, 'stage_completed', id, { stage: name, status: cycle.stages[name] });
    stage(start, 'history');
    stage(start + 1, 'planning');
    if (attempted) {
      event(start + 2, 'repair_authorized', id, { attempt: ++repairs.attempted });
      if (step === 'failed' || step === 'rejected') repairs[step]++;
      if (candidate) repairs.candidates++;
      if (published) repairs.verified++;
      if (!ambiguous) event(start + 3, 'repair_usage', id, { totals: { attempts: repairs.attempted,
        tokens: unknown ? null : 31337 * repairs.attempted, usdMicros: unknown ? null : 47250 * repairs.attempted } });
    }
    if (ambiguous) event(12, 'resumed', id, { gap: { from: stamp(2), to: stamp(12), unobservedMs: 600000, downtimeMs: null } });
    const end = ambiguous ? 30 : start + 7;
    stage(end - 4, 'repair');
    stage(end - 3, 'verification');
    stage(end - 2, 'publication');
    event(end - 1, 'cycle_completed', id, { status, budgetDecision: decision() });
    if (published) publications.push(publication(step, { publicationRunId: cycle.publicationRunId, observations: 0 }));
    if (ambiguous) break;
    for (const pub of publications) {
      const n = pub.pullNumber;
      const github = n === 5 ? 'failed' : 'passed';
      const sonar = n === 13 ? 'failed' : n < 10 ? 'unverified' : 'passed';
      const updated = pub.observations ? pub.latest.sonar.analysisAt : stamp(end - 1);
      pub.latest = { observedAt: stamp(end), pr: { state: n === 5 ? 'closed' : 'open', status: 'verified' },
        github: { status: github, workflows: pub.observations ? pub.latest.github.workflows : [workflow(4000 + n, github, end - 1)] },
        sonar: { status: sonar, gateStatus: sonar === 'passed' ? 'OK' : sonar === 'failed' ? 'ERROR' : 'NONE',
          revision: sonar === 'unverified' ? null : pub.commit, analysisAt: sonar === 'unverified' ? null : updated } };
      pub.observations++;
      monitoring.observations++;
      monitoring.github[github] = (monitoring.github[github] ?? 0) + 1;
      monitoring.sonar[sonar] = (monitoring.sonar[sonar] ?? 0) + 1;
      event(end, 'pr_observed', id, { observation: { pullNumber: n, ...pub.latest } });
    }
    event(end, 'monitoring_completed', id, { targets: publications.length, skipped: 0, invalid: 0 });
    event(end, 'idle', null, { until: stamp(index === sequence.length - 1 ? Math.max(30, start + 10) : start + 10) });
  }
  const minutes = Math.max(30, cycles.length * 10);
  const terminationReason = incomplete ? null : ambiguous ? 'reconciliation_required' : 'deadline';
  if (!incomplete) event(minutes, 'stopped', null, { reason: terminationReason });
  const elapsedMs = timeline.at(-1).elapsedMs;
  const unobservedMs = ambiguous ? 600000 : 0;
  const workWindowMs = ambiguous ? elapsedMs - unobservedMs : cycles.length * 420000;
  const warnings = [];
  if (repairs.verified) warnings.push('HUMAN_REVIEW_REQUIRED');
  if (repairs.failed || repairs.rejected) warnings.push('REVIEW_UNSUCCESSFUL_CYCLES');
  if (monitoring.github.failed) warnings.push('CHECK_GITHUB_ACTIONS');
  if (monitoring.sonar.failed || monitoring.sonar.unverified) warnings.push('CHECK_PR_QUALITY_GATE');
  if (ambiguous) warnings.push('MANUAL_RECONCILIATION_REQUIRED', 'REVIEW_UNOBSERVED_INTERVALS');
  if (unknown) warnings.push('USAGE_UNKNOWN');
  if (incomplete) warnings.push('SCHEDULE_NOT_FINAL');
  return { schemaVersion: 1, session: { runId, repository, projectKey, branch: 'main', baselineCommit: 'a'.repeat(40),
    startedAt: stamp(0), deadline: stamp(minutes), finishedAt: incomplete ? null : stamp(minutes),
    durationMs: minutes * 60000, elapsedMs, terminationReason, reconciliationRequired: ambiguous,
    evidence: incomplete ? 'incomplete' : ambiguous ? 'gaps' : 'complete' },
    timing: { startedAt: stamp(0), workWindowMs, idleWindowMs: elapsedMs - workWindowMs - unobservedMs,
      unobservedMs, downtimeMs: null, restarts: Number(ambiguous), maxWakeDelayMs: 0, lateWakeups: 0 },
    completedCycles: cycles.length, cycles, repairs, findings: { successfulPolls: cycles.length,
      uniqueDiscovered: cycles[0].discovery.discovered, uniqueSelected: cycles.filter(c => c.finding).length },
    usage: { tokens: unknown ? null : 31337 * repairs.attempted, estimatedUsdMicros: unknown ? null : 47250 * repairs.attempted,
      subscriptionCoveredUsdMicros: unknown ? null : 47250 * repairs.attempted },
    budgets: { maxTokens: unknown || !maxAttempts ? null : 200000, maxUsdMicros: unknown || !maxAttempts ? null : 500000,
      maxAttempts, lastCycleDecision: decision(), overshoot: {} }, publications, monitoring, warnings, timeline };
}

export const successReport = (over = {}) => ({ ...scenario(sessionId, [11, 'empty']), ...over });
export const multiReport = () => scenario('demo-multi', [11, 13, 'rejected', 'failed', 'empty'], [5]);
export const emptyReport = () => scenario('demo-empty', ['empty']);
export const failureReport = () => scenario('demo-failure', ['rejected', 'failed', 'regression_failed']);
export const historicalReport = () => scenario('demo-historical', ['monitor'], [5, 6]);
export const reconciliationReport = () => scenario('demo-reconciliation', ['reconciliation_required']);
export const incompleteReport = () => scenario('demo-incomplete', [11], [], true);
