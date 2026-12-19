import { isDeepStrictEqual } from 'node:util';
import { jsonClient, ProviderError } from './http.js';

const pageSize = 100;
const maxPages = 100;
const text = value => typeof value === 'string' && value.trim() !== '' && value.isWellFormed();
const positive = value => Number.isSafeInteger(value) && value > 0;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

class SonarError extends ProviderError {
  constructor(code, message) {
    super('SonarQube', code, message);
  }
}

function requireSchema(valid) {
  if (!valid) throw new SonarError('INVALID_RESPONSE', 'malformed response');
}

function client({ host = 'https://sonarcloud.io', projectKey, branch, ...options } = {}) {
  if (!text(projectKey) || !/^[\w.:-]+$/.test(projectKey) || !text(branch) || controls.test(branch)) {
    throw new TypeError('Invalid SonarQube options');
  }
  const request = jsonClient('SonarQube', { host, ...options });
  return { get: (path, params) => request(path, { ...params, branch }), projectKey, branch };
}

export async function fetchLatestAnalysis(options) {
  const { get, projectKey } = client(options);
  const data = await get('/api/project_analyses/search', { project: projectKey, ps: 1 });
  requireSchema(Array.isArray(data?.analyses) && data.analyses.length === 1
    && (data.paging === undefined || (data.paging?.pageIndex === 1 && data.paging.pageSize === 1 && positive(data.paging.total))));
  const { key, revision, date } = data.analyses[0] ?? {};
  requireSchema(text(key) && /^[\w-]{1,200}$/.test(key) && text(revision) && /^[a-f0-9]{40}$/.test(revision)
    && text(date) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/.test(date)
    && Number.isFinite(Date.parse(date)) && new Date(date.slice(0, 10)).toISOString().slice(0, 10) === date.slice(0, 10));
  return { key, revision, timestamp: new Date(date).toISOString() };
}

function fileReference(component, projectKey) {
  const prefix = `${projectKey}:`;
  requireSchema(text(component) && component.startsWith(prefix));
  const path = component.slice(prefix.length);
  const invalidPart = part => !part || part !== part.trim() || part.endsWith('.')
    || /^\.git$/i.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part);
  if (controls.test(path) || /[\\:%?*"<>|∕⁄／＼]/u.test(path) || path.split('/').some(invalidPart)) {
    throw new SonarError('UNSAFE_PATH', 'unsafe file path');
  }
  return path;
}

// Sonar durations use an eight-hour working day. Missing estimates are not zero.
function effortMinutes(value) {
  if (value == null) return null;
  const match = text(value) && /^(?:(\d+)d *)?(?:(\d+)h *)?(?:(\d+)min)?$/.exec(value);
  requireSchema(match);
  const minutes = Number(match[1] ?? 0) * 480 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  requireSchema(Number.isSafeInteger(minutes));
  return minutes;
}

function normalizeIssue(issue, projectKey, branch) {
  requireSchema(issue && (issue.project === undefined || issue.project === projectKey)
    && (issue.branch === undefined || issue.branch === branch)
    && issue.resolution == null && issue.resolved !== true);
  const { key: issueKey, rule, type, severity, impacts = [], component, line = null, message, status } = issue;
  requireSchema([issueKey, rule, type, severity, message, status].every(text)
    && (line === null || positive(line)) && Array.isArray(impacts));
  return {
    issueKey, projectKey, branch, rule, type, severity,
    impacts: impacts.map(impact => {
      requireSchema(text(impact?.softwareQuality) && text(impact.severity));
      return { softwareQuality: impact.softwareQuality, severity: impact.severity };
    }),
    filePath: fileReference(component, projectKey), line, message,
    effortMinutes: effortMinutes(issue.effort ?? issue.debt), status
  };
}

const compare = (a, b) => a < b ? -1 : Number(a > b);

/** Read all unresolved issues or reject. timeout is per request in milliseconds. */
export async function fetchSonarIssues(options) {
  const { get, projectKey, branch } = client(options);
  const findings = new Map();
  let total;
  for (let page = 1; page <= maxPages; page++) {
    const data = await get('/api/issues/search', {
      componentKeys: projectKey, resolved: false, ps: pageSize, p: page
    });
    const paging = data?.paging;
    requireSchema(Array.isArray(data?.issues) && Number.isSafeInteger(paging?.total) && paging.total >= 0);
    total ??= paging.total;
    if (total > pageSize * maxPages) throw new SonarError('PAGE_LIMIT', 'pagination limit exceeded');
    if (paging.pageIndex !== page || paging.pageSize !== pageSize || paging.total !== total
      || (data.total !== undefined && data.total !== total) || data.issues.length > pageSize
      || (data.p !== undefined && data.p !== page) || (data.ps !== undefined && data.ps !== pageSize)) {
      throw new SonarError('PAGINATION', 'inconsistent pagination');
    }
    for (const raw of data.issues) {
      const issue = normalizeIssue(raw, projectKey, branch);
      const previous = findings.get(issue.issueKey);
      if (previous && !isDeepStrictEqual(previous, issue)) {
        throw new SonarError('PAGINATION', 'conflicting duplicate issue');
      }
      findings.set(issue.issueKey, issue);
    }
    // A repeated key must never hide a missing issue, even on the final page.
    if (page * pageSize >= total) break;
    if (data.issues.length !== pageSize) throw new SonarError('PAGINATION', 'incomplete page');
  }
  if (findings.size !== total) throw new SonarError('PAGINATION', 'incomplete or inconsistent results');
  return [...findings.values()].sort((a, b) => compare(a.filePath, b.filePath)
    || compare(a.line ?? Infinity, b.line ?? Infinity) || compare(a.issueKey, b.issueKey));
}

/** The gate status is data, not an HTTP outcome. Uses the same options as issue search. */
export async function fetchQualityGate(options) {
  const { get, projectKey } = client(options);
  const data = await get('/api/qualitygates/project_status', { projectKey });
  const gate = data?.projectStatus;
  requireSchema(['OK', 'ERROR', 'WARN', 'NONE'].includes(gate?.status) && Array.isArray(gate.conditions));
  const conditions = gate.conditions.map(condition => {
    requireSchema(['OK', 'ERROR', 'WARN', 'NO_VALUE'].includes(condition?.status));
    const { status, metricKey, comparator, errorThreshold, warningThreshold, actualValue } = condition;
    const scalar = value => text(value) || Number.isFinite(value);
    requireSchema(text(metricKey) && text(comparator) && scalar(errorThreshold)
      && (warningThreshold === undefined || scalar(warningThreshold))
      && (scalar(actualValue) || (status === 'NO_VALUE' && actualValue == null)));
    return { status, metricKey, comparator, errorThreshold, actualValue: actualValue ?? null,
      ...(warningThreshold === undefined ? {} : { warningThreshold }) };
  });
  return { status: gate.status, conditions, failedConditions: conditions.filter(item => item.status === 'ERROR') };
}
