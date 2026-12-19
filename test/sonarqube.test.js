import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fetchSonarIssues, fetchQualityGate } from '../src/adapters/sonarqube.js';
import { main } from '../scripts/discover.js';

const projectKey = 'Kianiket11_DawnPR-Sandbox';
const branch = 'main';
const base = { projectKey, branch };
const issue = {
  key: 'A', project: projectKey, component: `${projectKey}:src/a.js`, rule: 'javascript:S3923',
  severity: 'MAJOR', type: 'BUG', line: 4, message: 'untrusted\n\x1b[31m', status: 'OPEN', effort: '5min',
  impacts: [{ softwareQuality: 'RELIABILITY', severity: 'MEDIUM' }]
};
const examples = ['S3923', 'S1764', 'S905', 'S2201', 'S1862'].map((id, i) =>
  ({ ...issue, key: `key-${i}`, rule: `javascript:${id}` }));
const page = (issues, total = issues.length, pageIndex = 1) => ({
  issues, paging: { pageIndex, pageSize: 100, total }
});
const options = data => ({ ...base, fetchImpl: async () => Response.json(data) });
const search = issues => fetchSonarIssues(options(page(issues)));
const condition = { status: 'OK', metricKey: 'coverage', comparator: 'LT', errorThreshold: '80', actualValue: '92' };
const failure = { ...condition, status: 'ERROR', actualValue: '70', warningThreshold: '85' };
const gate = (status = 'OK', conditions = [condition]) => ({ projectStatus: { status, conditions } });

test('anonymous issue GET scopes and encodes parameters and normalizes only selected fields', async () => {
  let request;
  const name = 'feature/a & b';
  const results = await fetchSonarIssues({ ...base, branch: name, fetchImpl(url, init) {
    request = { url, init };
    return Response.json(page(examples));
  } });
  const { url, init } = request;
  assert.equal(url.origin, 'https://sonarcloud.io');
  assert.equal(url.pathname, '/api/issues/search');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    componentKeys: projectKey, branch: name, resolved: 'false', ps: '100', p: '1'
  });
  assert.equal(init.method, 'GET');
  assert.equal(init.redirect, 'error');
  assert.equal(new Headers(init.headers).has('authorization'), false);
  assert.equal(results.length, 5);
  assert.deepEqual(results[0], {
    issueKey: 'key-0', projectKey, branch: name, rule: issue.rule, type: 'BUG', severity: 'MAJOR',
    impacts: issue.impacts, filePath: 'src/a.js', line: 4, message: issue.message, effortMinutes: 5, status: 'OPEN'
  });
  assert.deepEqual(await search([]), []);
});

test('sorts by exact path, numeric line then key, placing file-level issues last', async () => {
  const results = await search([
    { ...issue, key: 'Z', line: undefined, impacts: undefined, effort: undefined },
    { ...issue, key: 'X', line: 10, effort: '1d 2h 3min' }, { ...issue, key: 'B', effort: '1h' }, issue,
    { ...issue, key: 'Y', component: `${projectKey}:lib/${projectKey}/file.js`, effort: '0min' }
  ]);
  assert.deepEqual(results.map(item => item.issueKey), ['Y', 'A', 'B', 'X', 'Z']);
  assert.deepEqual(results.map(item => item.effortMinutes), [0, 5, 60, 603, null]);
  assert.equal(results[0].filePath, `lib/${projectKey}/file.js`);
  assert.equal(results.at(-1).line, null);
  assert.deepEqual(results.at(-1).impacts, []);
});

const hundred = Array.from({ length: 100 }, (_, i) => ({ ...issue, key: String(i) }));
function pages(second, calls) {
  return fetchSonarIssues({ ...base, fetchImpl(url) {
    calls.push(url.searchParams.get('p'));
    return Response.json(calls.length === 1 ? page(hundred, 101) : second);
  } });
}

test('follows pages, deduplicating overlaps only when every distinct issue is accounted for', async () => {
  const calls = [];
  const results = await pages(page([hundred[99], issue], 101, 2), calls);
  assert.deepEqual(calls, ['1', '2']);
  assert.equal(results.length, 101);
  assert.equal(new Set(results.map(item => item.issueKey)).size, 101);
});

test('rejects missing, changing, conflicting, repeated and excessive pages', async () => {
  for (const second of [page([], 101, 2), page([issue], 102, 2), page([issue], 101, 1),
    page([hundred[1]], 101, 2), page([{ ...hundred[1], line: 99 }, issue], 101, 2)]) {
    await assert.rejects(pages(second, []), { code: 'PAGINATION' });
  }
  for (const data of [page([], 101), page([], 1), page([issue], 0), { ...page([]), total: 1 },
    { ...page([]), p: 2 }, { ...page([]), ps: 50 },
    { issues: [], paging: { pageSize: 1, pageIndex: 1, total: 0 } }]) {
    await assert.rejects(fetchSonarIssues(options(data)), { code: 'PAGINATION' });
  }
  await assert.rejects(fetchSonarIssues(options(page([], 10001))), { code: 'PAGE_LIMIT' });
});

test('rejects foreign components and unsafe or invalid file references', async () => {
  for (const path of ['', '/tmp/a', 'C:/x', 'a\\b', '../a', 'a/../x', './a', 'a//x', 'dir/', 'a\0b',
    'a\nx', '.git/config', 'a/%2e%2e/x', 'a:b', 'a?x', 'NUL.js', 'a/.. /x', 'a∕x', '\u202ex']) {
    await assert.rejects(search([{ ...issue, component: `${projectKey}:${path}` }]), { code: 'UNSAFE_PATH' });
  }
  for (const fields of [{ component: `${projectKey}2:x` }, { component: projectKey },
    { project: 'other' }, { branch: 'other' }]) {
    await assert.rejects(search([{ ...issue, ...fields }]), { code: 'INVALID_RESPONSE' });
  }
});

test('validates host, signal and options before network access', async () => {
  let calls = 0;
  const hosts = ['http://host', 'https://u:p@host', 'https://@host', 'https://host?', 'https://host#',
    'https://host?q=secret', 'https://host#x', 'https://host/path', 'https://bad:port', 'https:///host'];
  for (const invalid of [...hosts.map(host => ({ host })), { timeout: 0 }, { signal: {} }, { branch: '' },
    { token: 'secret\nx' }, { projectKey: 'a,b' }]) {
    await assert.rejects(fetchSonarIssues({ ...base, ...invalid, fetchImpl() { calls++; } }), TypeError);
  }
  assert.equal(calls, 0);
});

test('explicit bearer auth stays out of URLs and errors; HTTP failures never retry', async () => {
  for (const status of [301, 307, 401, 403, 404, 429, 500, 503]) {
    const requests = [];
    await assert.rejects(fetchSonarIssues({ ...base, token: 'secret', fetchImpl(url, init) {
      requests.push({ url, init });
      return new Response('private secret', { status });
    } }), error => {
      assert.equal(error.code, status < 400 ? 'REDIRECT' : `HTTP_${status}`);
      assert.doesNotMatch(error.stack, /secret|private/);
      return true;
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].init.headers.Authorization, 'Bearer secret');
    assert.doesNotMatch(requests[0].url.href, /secret/);
  }
  await assert.rejects(fetchSonarIssues({ ...base, fetchImpl() { throw new Error('secret'); } }),
    { code: 'NETWORK', message: 'SonarQube: request failed' });
});

test('invalid JSON and malformed issue or gate schemas are identifiable failures', async () => {
  await assert.rejects(fetchSonarIssues({ ...base, fetchImpl: () => new Response('secret') }),
    { code: 'INVALID_JSON', message: 'SonarQube: invalid JSON' });
  for (const data of [null, {}, { issues: [] }, page([], -1), page([null])]) {
    await assert.rejects(fetchSonarIssues(options(data)), { code: 'INVALID_RESPONSE' });
  }
  for (const fields of [{ key: '' }, { message: {} }, { impacts: [null] }, { line: 0 }, { line: 1.2 },
    { effort: '5' }, { effort: '999999999999999999d' }]) {
    await assert.rejects(search([{ ...issue, ...fields }]), { code: 'INVALID_RESPONSE' });
  }
  for (const data of [{}, gate('bad'), gate('OK', null), gate('OK', [null]), gate('OK', [{ status: 'OK' }])]) {
    await assert.rejects(fetchQualityGate(options(data)), { code: 'INVALID_RESPONSE' });
  }
});

test('bounds advertised and streamed response bytes', async () => {
  for (const response of [new Response('{}', { headers: { 'Content-Length': '9999999' } }),
    new Response(new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.alloc(2 * 1024 * 1024));
      controller.enqueue(Buffer.alloc(1));
    } }))]) {
    await assert.rejects(fetchSonarIssues({ ...base, fetchImpl: () => response }), { code: 'SIZE_LIMIT' });
  }
});

test('timeout covers transport and stalled bodies, even when fetch ignores abort', async () => {
  for (const result of [new Promise(() => {}), new Response(new ReadableStream())]) {
    let signal;
    await assert.rejects(fetchSonarIssues({ ...base, timeout: 10, fetchImpl(url, init) {
      signal = init.signal;
      return result;
    } }), { code: 'TIMEOUT' });
    assert.equal(signal.aborted, true);
  }
});

test('cancels in flight and before startup without exposing the reason', async () => {
  const controller = new AbortController();
  let calls = 0;
  const request = { ...base, signal: controller.signal, fetchImpl() {
    calls++;
    controller.abort('private');
    return new Promise(() => {});
  } };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(fetchSonarIssues(request), { code: 'CANCELLED', message: 'SonarQube: request cancelled' });
  }
  assert.equal(calls, 1);
});

test('quality gate preserves passing and failing measurements and scopes the GET', async () => {
  assert.deepEqual(await fetchQualityGate(options(gate())), { status: 'OK', conditions: [condition], failedConditions: [] });
  let request;
  const result = await fetchQualityGate({ ...base, host: 'https://example.test/', fetchImpl(url, init) {
    request = { url, init };
    return Response.json(gate('ERROR', [condition, failure]));
  } });
  assert.equal(request.url.origin + request.url.pathname, 'https://example.test/api/qualitygates/project_status');
  assert.deepEqual(Object.fromEntries(request.url.searchParams), base);
  assert.equal(request.init.method, 'GET');
  assert.deepEqual(result, { status: 'ERROR', conditions: [condition, failure], failedConditions: [failure] });
});

const args = ['--project', projectKey, '--branch', branch];
async function cli(extra, env = { SONARQUBE_TOKEN: 'secret' }, status = 200) {
  const stdout = [], stderr = [], headers = [];
  const code = await main([...args, ...extra], { env, output: {
    log: line => stdout.push(line), error: line => stderr.push(line)
  }, fetchImpl(url, init) {
    headers.push(init.headers.Authorization);
    const data = headers.length === 1 ? page([issue, { ...issue, key: 'B', line: undefined, effort: undefined }])
      : gate('ERROR', [failure]);
    return Response.json(data, { status });
  } });
  return { code, stdout, stderr, headers };
}

test('CLI groups findings, withholds ambient credentials and succeeds for a failed gate', async () => {
  const { code, stdout, stderr, headers } = await cli([]);
  assert.equal(code, 0);
  assert.deepEqual(stderr, []);
  assert.deepEqual(headers, [undefined, undefined]);
  assert.equal(stdout[0], `Project: ${projectKey}  Branch: main
Unresolved findings: 2
javascript:S3923 (2)
  src/a.js (2)
    line 4: MAJOR BUG, 5 min
    line unknown: MAJOR BUG, unknown
Estimated remediation: 5 min (+ 1 unknown)
Quality gate: ERROR
Failed conditions: 1
  coverage: 70 LT 80`);
});

test('CLI JSON contains both results, with auth only on opt-in', async () => {
  const { code, stdout, headers } = await cli(['--auth', '--json']);
  assert.equal(code, 0);
  assert.deepEqual(headers, ['Bearer secret', 'Bearer secret']);
  const report = JSON.parse(stdout[0]);
  assert.equal(report.total, 2);
  assert.equal(report.findings[0].message, issue.message);
  assert.deepEqual(report.qualityGate.failedConditions, [failure]);
  assert.doesNotMatch(stdout[0], /secret/);
});

test('CLI rejects token arguments or missing credentials and prints no partial report on failure', async () => {
  for (const extra of [['--token=secret'], ['--token', 'secret'], ['--auth']]) {
    const result = await cli(extra, {});
    assert.equal(result.code, 2);
    assert.deepEqual(result.headers, []);
    assert.doesNotMatch(result.stderr.join(''), /secret/);
  }
  const result = await cli(['--json'], {}, 403);
  assert.equal(result.code, 1);
  assert.deepEqual(result.stdout, []);
  assert.deepEqual(result.stderr, ['SonarQube: HTTP 403']);
  const child = spawnSync(process.execPath, ['scripts/discover.js'], { encoding: 'utf8' });
  assert.equal(child.status, 2);
  assert.match(child.stderr, /Usage:/);
});
