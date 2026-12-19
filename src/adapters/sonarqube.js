import { isDeepStrictEqual } from 'node:util';

const pageSize = 100;
const maxPages = 100;
const maxBytes = 2 * 1024 * 1024;
const text = value => typeof value === 'string' && value.trim() !== '' && value.isWellFormed();
const positive = value => Number.isSafeInteger(value) && value > 0;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

class SonarError extends Error {
  constructor(code, message) {
    super(`SonarQube: ${message}`);
    this.code = code;
  }
}

function requireSchema(valid) {
  if (!valid) throw new SonarError('INVALID_RESPONSE', 'malformed response');
}

function client({ host = 'https://sonarcloud.io', projectKey, branch, token, timeout = 15000,
  signal, fetchImpl = globalThis.fetch } = {}) {
  if (!text(host) || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(host) || !URL.canParse(host)) {
    throw new TypeError('Invalid SonarQube HTTPS host');
  }
  if (!text(projectKey) || !/^[\w.:-]+$/.test(projectKey) || !text(branch) || controls.test(branch)
    || !positive(timeout) || timeout > 300000 || typeof fetchImpl !== 'function'
    || (signal !== undefined && !(signal instanceof AbortSignal))
    || (token !== undefined && (!text(token) || !/^[\x21-\x7e]+$/.test(token)))) {
    throw new TypeError('Invalid SonarQube options');
  }
  const headers = { Accept: 'application/json' };
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;

  async function get(path, params) {
    const url = new URL(path, host);
    url.search = new URLSearchParams({ ...params, branch });
    const controller = new AbortController();
    const cancel = () => controller.abort(new SonarError('CANCELLED', 'request cancelled'));
    if (signal?.aborted) cancel();
    controller.signal.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(new SonarError('TIMEOUT', 'request timed out')), timeout);
    // Also bound injected transports that ignore the signal, including stalled body reads.
    const stopped = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    try {
      const request = readResponse(fetchImpl, url, { method: 'GET', headers, redirect: 'error', signal: controller.signal });
      return await Promise.race([request, stopped]);
    } catch (error) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error instanceof SonarError) throw error;
      throw new SonarError('NETWORK', 'request failed');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      controller.abort();
    }
  }
  return { get, projectKey, branch };
}

async function readResponse(fetchImpl, url, init) {
  const response = await fetchImpl(url, init);
  const { status, body, headers } = response;
  if (response.redirected || (status >= 300 && status < 400)) {
    throw new SonarError('REDIRECT', 'redirect rejected');
  }
  requireSchema(Number.isInteger(status) && status >= 100 && status <= 599);
  if (status !== 200) throw new SonarError(`HTTP_${status}`, `HTTP ${status}`);
  requireSchema(body && typeof body.getReader === 'function');
  const tooLarge = new SonarError('SIZE_LIMIT', 'response too large');
  if (Number(headers.get('content-length')) > maxBytes) throw tooLarge;
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      reader.cancel().catch(() => {});
      throw tooLarge;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new SonarError('INVALID_JSON', 'invalid JSON');
  }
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
    && (issue.branch === undefined || issue.branch === branch));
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
