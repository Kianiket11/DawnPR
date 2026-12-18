import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { runTirion } from '../src/adapters/tirion.js';

const workspace = realpathSync(process.cwd());
const options = { workspace, prompt: 'Check "this"; $(echo not-executed)\nsecond line' };
const tools = { calls: 1, successes: 1, errors: 0, denials: 0 };
const response = {
  schema_version: 1, session_id: 'example', outcome: { status: 'completed' },
  exit_code: 0, exit_classification: 'success', final_text: 'All done', stop_reason: 'end_turn',
  tools, permissions: { mode: 'fail-on-ask', auto_approved: 0, denied: 0 },
  provider: 'openai_codex', effective_model: 'gpt-6.3-astra', model_steps: 2,
  sandbox_degraded: false, approval_bypass: false
};

// Inject Node instead of resolving Tirion. Exercise real stdio, exit codes and signals.
function fake(source) {
  return (_file, _args, settings) => spawn(process.execPath, ['--input-type=module', '-e', source], settings);
}

function reply(overrides, code = 0) {
  const json = JSON.stringify({ ...response, ...overrides });
  return fake(`
    process.stdin.resume();
    process.stderr.write('private provider diagnostics');
    process.stdout.write(${JSON.stringify(json)});
    process.exitCode = ${code};
  `);
}

test('normalizes turn usage without mixing in session totals or unknown metrics', async () => {
  const turn = {
    input_tokens: 19612, output_tokens: 140, reasoning_output_tokens: 0,
    cached_input_tokens: 9472, cache_write_input_tokens: 0, estimated_usd_micros: 90508,
    subscription_covered_usd_micros: 90508, priced_provider_calls: 2, provider_request_attempts: 2
  };
  const usage = {
    turn: { ...turn, unknown_metric: 42 },
    session: { input_tokens: 99999, total_tokens: 100000 },
    input_tokens: 80000, total_tokens: 90000
  };
  const result = await runTirion(options, reply({ usage }));
  assert.equal(result.success, true);
  assert.deepEqual(result.usage, turn);
});

test('legacy flat usage retains supported metrics and excludes unknown fields', async () => {
  const legacy = {
    input_tokens: 10, output_tokens: 3, total_tokens: 13, cached_input_tokens: 4,
    reasoning_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 5
  };
  const result = await runTirion(options, reply({ usage: { ...legacy, unknown: 7 } }));
  assert.deepEqual(result.usage, legacy);
});

test('missing or malformed usage yields empty statistics without falling back from an invalid turn', async () => {
  for (const usage of [undefined, null, 'invalid', [], { session: { input_tokens: 5 } },
    { turn: null, input_tokens: 5 }, { turn: [], input_tokens: 5 }, { turn: {}, input_tokens: 5 }]) {
    const result = await runTirion(options, reply({ usage }));
    assert.equal(result.success, true);
    assert.deepEqual(result.usage, {});
  }
});

test('usage accepts only non-negative safe integers', async () => {
  const turn = {
    input_tokens: -1, output_tokens: 1.5, estimated_usd_micros: Number.MAX_SAFE_INTEGER + 1,
    cached_input_tokens: '12', priced_provider_calls: null, reasoning_output_tokens: false,
    provider_request_attempts: 0, total_tokens: Number.MAX_SAFE_INTEGER
  };
  const result = await runTirion(options, reply({ usage: { turn } }));
  assert.deepEqual(result.usage, { provider_request_attempts: 0, total_tokens: Number.MAX_SAFE_INTEGER });
});

test('defaults are sandboxed, the prompt travels only on stdin and credentials stay out of the child', async t => {
  const vars = { GITHUB_TOKEN: 'test-secret', SONARQUBE_TOKEN: 'test-secret', GH_TOKEN: 'test-secret',
    SONARQUBE_HOST: 'private', TIRION_HOME: '/saved-profile', TIRION_ACCESS: 'full', NODE_OPTIONS: '--trace-warnings' };
  for (const [key, value] of Object.entries(vars)) {
    const original = process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
    process.env[key] = value;
  }
  let invocation;
  const result = await runTirion(options, (file, args, settings) => {
    invocation = { file, args, settings };
    return fake(`
      let prompt = '';
      process.stdin.setEncoding('utf8');
      for await (const chunk of process.stdin) prompt += chunk;
      const data = ${JSON.stringify(response)};
      data.final_text = prompt === ${JSON.stringify(options.prompt)} ? 'matched' : 'wrong prompt';
      data.usage = { input_tokens: 7, output_tokens: 2, diagnostic: 'private' };
      process.stderr.write('not part of the JSON');
      process.stdout.write(JSON.stringify(data));
    `)(file, args, settings);
  });
  const { file, args, settings } = invocation;
  assert.equal(file, 'tirion');
  assert.equal(settings.shell, false);
  assert.equal(settings.cwd, workspace);
  assert.deepEqual(args, ['--cd', workspace, '--mode', 'build', '--access', 'workspace',
    '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask',
    '--build-provider-profile', 'chatgpt', '--build-base-model', 'gpt-6.3-astra',
    '--reasoning-effort', 'medium', '--timeout', '120', '--format', 'result-json', '--prompt', '-']);
  for (const key of Object.keys(vars)) {
    assert.equal(settings.env[key], key === 'TIRION_HOME' ? vars[key] : undefined);
  }
  assert.ok(result.durationMs >= 0);
  assert.deepEqual(result, { success: true, sessionId: 'example', effectiveModel: 'gpt-6.3-astra',
    provider: 'openai_codex', durationMs: result.durationMs, finalResponse: 'matched', tools,
    modelSteps: 2, usage: { input_tokens: 7, output_tokens: 2 }, exitClassification: 'success', exitCode: 0 });
});

test('accepts explicit settings and rejects invalid inputs before launch', async () => {
  let calls = 0;
  let args;
  const launch = (file, argv, settings) => {
    calls++;
    args = argv;
    return reply({})(file, argv, settings);
  };
  const result = await runTirion({ ...options, model: 'vendor/model', providerProfile: 'saved',
    timeout: 12, reasoningEffort: 'high' }, launch);
  assert.equal(result.success, true);
  assert.deepEqual(args.slice(10, 18), ['--build-provider-profile', 'saved', '--build-base-model',
    'vendor/model', '--reasoning-effort', 'high', '--timeout', '12']);
  for (const invalid of [{ workspace: import.meta.filename }, { workspace: 'missing\0dir' },
    { prompt: ' ' }, { prompt: 5 }, { timeout: 0 }, { timeout: 1.1 }, { timeout: '2' },
    { providerProfile: '--access' }, { model: 'a b' }, { reasoningEffort: 'bad' },
    { signal: {} }, { access: 'full' }]) {
    await assert.rejects(runTirion({ ...options, ...invalid }, launch), TypeError);
  }
  assert.equal(calls, 1);
});

test('malformed JSON, schema mismatches and unsafe permissions fail closed', async () => {
  const broken = await runTirion(options, fake(`process.stdout.write('bad private JSON');`));
  assert.equal(broken.reason, 'invalid_json');
  assert.doesNotMatch(JSON.stringify(broken), /private/);
  for (const invalid of [{ schema_version: 2 }, { tools: null }, { model_steps: -1 },
    { outcome: { status: 'failed' } }, { final_text: null }, { session_id: '' }]) {
    assert.equal((await runTirion(options, reply(invalid))).reason, 'invalid_result');
  }
  for (const unsafe of [{ approval_bypass: true }, { sandbox_degraded: true }, { sandbox_degraded: undefined },
    { permissions: { ...response.permissions, auto_approved: 1 } }, { permissions: null }]) {
    assert.equal((await runTirion(options, reply(unsafe))).reason, 'unsafe_execution');
  }
});

test('failure metadata supports reconciliation without retrying or exposing diagnostics', async () => {
  for (const [classification, code, reason] of [
    ['permission_fail', 1, 'permission_denied'], ['connection_lost', 75, 'provider_failure'],
    ['failure', 1, 'process_exit'], ['cancelled', 130, 'cancelled'], ['cancelled', 143, 'timeout']
  ]) {
    let attempts = 0;
    const launch = reply({ exit_classification: classification, exit_code: code,
      outcome: { status: 'failed' }, error: 'private provider error', final_text: options.prompt }, code);
    const result = await runTirion(options, (...args) => {
      attempts++;
      return launch(...args);
    });
    assert.equal(attempts, 1);
    assert.equal(result.success, false);
    assert.equal(result.workspaceMayHaveChanged, true);
    assert.equal(result.reason, reason);
    assert.equal(result.sessionId, 'example');
    assert.equal(result.exitCode, code);
    assert.equal(result.exitClassification, classification);
    assert.doesNotMatch(JSON.stringify(result), /private|not-executed/);
  }
  assert.equal((await runTirion(options, reply({}, 7))).reason, 'process_exit');
  assert.equal((await runTirion(options, reply({ tools: { ...tools, denials: 1 } }))).reason, 'permission_denied');
});

test('a missing executable is distinguished from a launched failure', async () => {
  const missing = (_file, _args, settings) => spawn(join(workspace, `missing-${randomUUID()}`), [], settings);
  const result = await runTirion(options, missing);
  assert.equal(result.workspaceMayHaveChanged, false);
  assert.equal(result.reason, 'not_found');
});

test('bounds stdout and stderr, killing producers instead of parsing truncated results', async () => {
  for (const stream of ['stdout', 'stderr']) {
    const result = await runTirion(options, fake(`
      process.${stream}.write(Buffer.alloc(1024 * 1024 + 1));
      setInterval(() => {}, 1000);
    `));
    assert.equal(result.reason, 'output_limit');
    assert.equal(result.workspaceMayHaveChanged, true);
  }
});

test('deadline escalates against an unresponsive child', { timeout: 6000 }, async () => {
  let child;
  const result = await runTirion({ ...options, timeout: 1 }, (...args) => {
    child = fake(`
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    `)(...args);
    return child;
  });
  assert.equal(result.reason, 'timeout');
  assert.ok(result.durationMs < 5000);
  if (process.platform !== 'win32') assert.equal(child.signalCode, 'SIGKILL');
});

test('cancellation before launch and during execution never discloses the abort reason', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const request = { ...options, signal: controller.signal };
  let attempts = 0;
  const launch = (...args) => {
    attempts++;
    const child = fake(`
      process.stdout.write('ready');
      setInterval(() => {}, 1000);
    `)(...args);
    child.stdout.once('data', () => controller.abort('private reason'));
    return child;
  };
  const running = await runTirion(request, launch);
  assert.equal(running.reason, 'cancelled');
  assert.equal(running.workspaceMayHaveChanged, true);
  assert.doesNotMatch(JSON.stringify(running), /private/);
  const cancelled = await runTirion(request, launch);
  assert.equal(cancelled.reason, 'cancelled');
  assert.equal(cancelled.workspaceMayHaveChanged, false);
  assert.equal(attempts, 1);
});
