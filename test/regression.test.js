import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { isolatedExecutor, report } from '../src/adapters/regression.js';

const image = `sha256:${'b'.repeat(64)}`;
const request = { workspace: '/temporary/checkout', lockDigest: 'a'.repeat(64), timeout: 1000 };
const counts = { tests: 1, passed: 1, failed: 0, todo: 0, skipped: 0, cancelled: 0 };
const config = { Labels: { 'dawnpr.lock.sha256': request.lockDigest } };
function docker(t, mode) {
  const calls = [];
  const launch = (command, args, options) => {
    calls.push({ command, args, options });
    if (args[2] === 'start' && mode === 'launch') throw new Error('start unavailable');
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = t.mock.fn(() => child.emit('close', null));
    queueMicrotask(() => {
      const action = args[2];
      if (action === 'image') {
        if (mode === 'missing') child.emit('error', new Error('no docker'));
        child.stdout.write(JSON.stringify(mode === 'mismatch' ? {} : config));
      }
      if (action === 'start') {
        if (mode === 'timeout') return;
        if (mode === 'overflow') child.stderr.write(Buffer.alloc(600000));
        if (mode === 'cancel') request.signalController.abort();
        child.stdout.write(mode === 'bad' ? 'not-json' : `["/suite/test.js",1,"case"]\n${JSON.stringify(counts)}`);
      }
      child.emit('close', mode === 'rm' && action === 'rm' ? 1 : 0);
    });
    return child;
  };
  return { calls, execute: isolatedExecutor(image, launch) };
}

test('fixed Docker invocation pins image and lock, forbids network, writes, privilege, pulls and host environment', async t => {
  const { calls, execute } = docker(t);
  const result = await execute(request);
  assert.equal(result.passed, 1);
  assert.match(result.suite, /^[a-f0-9]{64}$/);
  assert.deepEqual(calls.map(call => call.args[2]), ['image', 'create', 'start', 'rm']);
  const { args, options } = calls[1];
  for (const flag of [image, '--network=none', '--pull=never', '--cap-drop=ALL', '--read-only', '--pids-limit=64',
    '--memory=512m', '--cpus=1', '--user=65534:65534', '--test', '-i', 'type=bind,src=/temporary/checkout,dst=/suite,readonly']) {
    assert.ok(args.includes(flag), flag);
  }
  assert.equal(calls[1].args[5], calls[3].args.at(-1));
  assert.deepEqual(Object.keys(options.env), ['PATH', 'HOME', 'DOCKER_CONFIG']);
  const url = args.at(-1).slice('--test-reporter='.length);
  const { default: reporter } = await import(url);
  assert.equal(reporter.toString(), report.toString());
});

test('reporter ignores child logs, file-level passes, skipped cases and per-file totals', async () => {
  const data = { details: { type: 'test' }, name: 'case', line: 1, file: '/suite/test.js' };
  const events = [{ type: 'test:stdout', data: 'spoof' }, { type: 'test:pass', data },
    { type: 'test:pass', data: { ...data, skip: true } }, { type: 'test:pass', data: { ...data, line: undefined } },
    { type: 'test:summary', data: { counts, file: data.file } }, { type: 'test:summary', data: { counts } }];
  const rows = [];
  for await (const line of report(events)) rows.push(JSON.parse(line));
  assert.deepEqual(rows, [[data.file, data.line, data.name], counts]);
});

test('missing isolation, malformed reports, cancellation, timeouts and unconfirmed removal fail closed', async t => {
  assert.equal((await isolatedExecutor(undefined)(request)).error, 'ISOLATION_UNAVAILABLE');
  for (const [mode, expected] of Object.entries({ missing: 'ISOLATION_UNAVAILABLE', launch: 'ISOLATION_UNAVAILABLE', mismatch: 'DEPENDENCY_MISMATCH',
    timeout: 'TIMEOUT', cancel: 'CANCELLED', overflow: 'OUTPUT_LIMIT', bad: 'INVALID_REPORT', rm: 'TERMINATION_UNCONFIRMED' })) {
    const { execute, calls } = docker(t, mode);
    request.signalController = new AbortController();
    const result = await execute({ ...request, timeout: 30, signal: request.signalController.signal });
    assert.equal(result.error, expected, mode);
    if (calls.length > 1) assert.equal(calls.at(-1).args[2], 'rm');
  }
});
