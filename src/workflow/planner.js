import { isSourcePath, safeRepositoryPath } from '../workspace/policy.js';

const rules = new Set(['javascript:S3923', 'javascript:S1764', 'javascript:S905', 'javascript:S2201', 'javascript:S1862']);
const severities = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO'];
const compare = (a, b) => a < b ? -1 : Number(a > b);
const excluded = /(?:^|[./_-])(?:generated|gen|dist|build|vendor|coverage|dependencies|config|docs?|__mocks__|fixtures?|min|bundle)(?:[./_-]|$)/i;

export function candidatePath(path) {
  return safeRepositoryPath(path) && isSourcePath(path) && !excluded.test(path);
}

// Only these fields may cross the Omega boundary. Messages are not instructions.
export function projectFinding({ issueKey, projectKey, branch, rule, severity, type, status, filePath, line }) {
  return { issueKey, projectKey, branch, rule, severity, type, status, filePath, line };
}

function rejection(finding, target, lines) {
  const { issueKey, projectKey, branch, rule, severity, status, filePath, line } = finding;
  if (projectKey !== target.projectKey || branch !== target.branch) return 'IDENTITY';
  if (typeof issueKey !== 'string' || !/^[\w-]{1,200}$/.test(issueKey)) return 'ISSUE_KEY';
  if (!['OPEN', 'CONFIRMED', 'REOPENED'].includes(status) || !severities.includes(severity)) return 'NOT_ACTIONABLE';
  if (!rules.has(rule)) return 'UNSUPPORTED_RULE';
  if (!candidatePath(filePath)) return 'SOURCE_PATH';
  if (!lines.has(filePath)) return 'NOT_TRACKED_SOURCE';
  if (!Number.isSafeInteger(line) || line < 1 || line > lines.get(filePath)) return 'INVALID_LINE';
  return null;
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Pure selection over normalized discovery and a map of committed regular files to line counts. */
export function createRepairPlan(target, { findings, analysis, qualityGate }, lines) {
  const eligible = [];
  const rejectionCounts = {};
  for (const finding of findings) {
    const reason = rejection(finding, target, lines);
    if (reason) rejectionCounts[reason] = (rejectionCounts[reason] ?? 0) + 1;
    else eligible.push(projectFinding(finding));
  }
  eligible.sort((a, b) => severities.indexOf(a.severity) - severities.indexOf(b.severity)
    || compare(a.filePath, b.filePath) || a.line - b.line || compare(a.issueKey, b.issueKey));
  const selectedFinding = eligible[0] ?? null;
  const { repository, projectKey, branch, baselineCommit, maxChangedLines } = target;
  return freeze({ schemaVersion: 1, status: selectedFinding ? 'planned' : 'no_eligible_findings',
    requiresBaselineRevalidation: true, repository, projectKey, branch, baselineCommit,
    analysis: { ...analysis }, selectedFinding, allowedPaths: selectedFinding ? [selectedFinding.filePath] : [],
    maxChangedFiles: 1, maxChangedLines, qualityGate: { ...qualityGate },
    totalDiscovered: findings.length, eligibleCount: eligible.length,
    rejectionCounts: Object.fromEntries(Object.entries(rejectionCounts).sort(([a], [b]) => compare(a, b))) });
}
