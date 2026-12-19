import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { delimiter, isAbsolute } from 'node:path';

const fields = new Set(['workspace', 'prompt', 'providerProfile', 'model', 'reasoningEffort', 'timeout', 'signal']);
const efforts = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const classifications = new Set(['success', 'failure', 'incomplete', 'cancelled', 'permission_fail',
  'connection_lost', 'budget_cap', 'structured_output_invalid']);
const text = value => typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
const identifier = value => text(value) && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,199}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;

async function validate(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some(key => !fields.has(key))) throw new TypeError('Invalid Tirion options');
  const { workspace, prompt, providerProfile = 'chatgpt', model = 'gpt-6.3-astra',
    reasoningEffort = 'medium', timeout = 120, signal } = options;
  if (!text(workspace)) throw new TypeError('Invalid workspace');
  if (!text(prompt) || !prompt.isWellFormed() || Buffer.byteLength(prompt) > 1024 * 1024) {
    throw new TypeError('Invalid prompt');
  }
  if (!identifier(providerProfile)) throw new TypeError('Invalid providerProfile');
  if (!identifier(model)) throw new TypeError('Invalid model');
  if (!efforts.has(reasoningEffort)) throw new TypeError('Invalid reasoningEffort');
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 86400) throw new TypeError('Invalid timeout');
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('Invalid signal');
  const directory = await realpath(workspace).catch(() => null);
  if (!directory || !(await stat(directory).catch(() => null))?.isDirectory()) {
    throw new TypeError('Workspace must be an existing directory');
  }
  return { directory, prompt, providerProfile, model, reasoningEffort, timeout, signal };
}

function environment() {
  const env = Object.create(null);
  for (const key of ['HOME', 'USER', 'TMPDIR', 'LANG', 'LC_ALL', 'TIRION_HOME', 'TIRION_SETTINGS_PATH',
    'SystemRoot', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // Never resolve the executable through a relative entry in the target workspace.
  env.PATH = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).join(delimiter);
  return env;
}

function failure(reason, launched, exitCode = null, exitClassification = null, sessionId = null) {
  return { success: false, reason, exitCode, exitClassification, sessionId, workspaceMayHaveChanged: launched };
}

function normalize(bytes, code, signal) {
  let data;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return failure(code === 0 ? 'invalid_json' : 'process_exit', true, code);
  }
  const classification = classifications.has(data?.exit_classification) ? data.exit_classification : null;
  const sessionId = identifier(data?.session_id) ? data.session_id : null;
  const fail = reason => failure(reason, true, code, classification, sessionId);
  if (signal || code !== data?.exit_code) return fail('process_exit');
  if (data?.schema_version !== 1 || !classification) return fail('invalid_result');
  const { tools, permissions } = data;
  if (data.sandbox_degraded === true || data.approval_bypass === true || permissions?.auto_approved > 0) {
    return fail('unsafe_execution');
  }
  if (classification === 'permission_fail' || permissions?.denied > 0 || tools?.denials > 0) {
    return fail('permission_denied');
  }
  if (classification === 'cancelled') return fail(code === 143 ? 'timeout' : 'cancelled');
  if (classification === 'connection_lost' || data.stop_reason === 'refusal') return fail('provider_failure');
  if (code !== 0 || classification !== 'success') return fail('process_exit');
  if (data.sandbox_degraded !== false || data.approval_bypass !== false
    || permissions?.mode !== 'fail-on-ask' || permissions.auto_approved !== 0 || permissions.denied !== 0) {
    return fail('unsafe_execution');
  }
  const stats = ['calls', 'successes', 'errors', 'denials'];
  if (!sessionId || data.outcome?.status !== 'completed' || data.stop_reason !== 'end_turn'
    || !text(data.final_text) || !identifier(data.provider) || !identifier(data.effective_model)
    || !count(data.model_steps) || !stats.every(key => count(tools?.[key])) || data.error != null) {
    return fail('invalid_result');
  }
  // Only legacy results omit turn. Never fill gaps with session totals.
  const source = data.usage?.turn === undefined ? data.usage : data.usage.turn;
  const usage = normalizeTirionUsage(source);
  return {
    success: true, sessionId, effectiveModel: data.effective_model, provider: data.provider,
    finalResponse: data.final_text, tools: Object.fromEntries(stats.map(key => [key, tools[key]])),
    modelSteps: data.model_steps, usage, exitCode: code, exitClassification: classification
  };
}

export function normalizeTirionUsage(source) {
  const usage = {};
  if (source !== null && typeof source === 'object' && !Array.isArray(source)) {
    for (const key of ['input_tokens', 'output_tokens', 'total_tokens', 'cached_input_tokens',
      'reasoning_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
      'reasoning_output_tokens', 'cache_write_input_tokens', 'estimated_usd_micros',
      'subscription_covered_usd_micros', 'priced_provider_calls', 'provider_request_attempts']) {
      if (count(source[key])) usage[key] = source[key];
    }
  }
  return usage;
}

function execute(child, { prompt, timeout, signal }) {
  return new Promise(resolve => {
    const stdout = [];
    const stderr = [];
    let size = 0;
    let stopped;
    let settled = false;
    let escalation, deadline;
    const timer = setTimeout(() => stop('timeout'), timeout * 1000);
    const abort = () => stop('cancelled');

    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(escalation);
      clearTimeout(deadline);
      signal?.removeEventListener('abort', abort);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(result);
    }

    function terminate(name) {
      if (!child.pid) return;
      try {
        // The POSIX child leads its own group, including ordinary tool subprocesses.
        if (process.platform !== 'win32') process.kill(-child.pid, name);
        else child.kill(name);
      } catch {
        // It may have exited between the signal request and delivery.
        if (child.exitCode === null && child.signalCode === null) child.kill(name);
      }
    }

    function stop(reason) {
      if (settled || stopped) return;
      stopped = reason;
      terminate('SIGTERM');
      escalation = setTimeout(() => terminate('SIGKILL'), 250);
      deadline = setTimeout(() => {
        child.unref();
        finish({ ...failure(reason, Boolean(child.pid), child.exitCode), terminationUnconfirmed: true });
      }, 1000);
    }

    function capture(stream, chunks) {
      stream.on('data', chunk => {
        if (stopped || settled) return;
        size += chunk.length;
        if (size > 1024 * 1024) return stop('output_limit');
        chunks.push(chunk);
      });
      stream.on('error', () => stop('stream_error'));
    }
    capture(child.stdout, stdout);
    capture(child.stderr, stderr);
    child.once('error', error => {
      if (!child.pid) finish(failure(error.code === 'ENOENT' ? 'not_found' : 'launch_failed', false));
      else stop('process_error');
    });
    child.once('close', (code, exitSignal) => {
      if (settled) return;
      if (stopped) {
        if (process.platform !== 'win32') terminate('SIGKILL');
        finish(failure(stopped, Boolean(child.pid), code));
      } else {
        finish(normalize(Buffer.concat(stdout), code, exitSignal));
      }
    });
    child.stdin.on('error', error => {
      // A CLI rejecting its arguments can exit before reading the prompt.
      if (error.code !== 'EPIPE') stop('stream_error');
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else child.stdin.end(prompt);
  });
}

/** One attempt only. Timeout is in seconds; reconcile launched failures before retrying. */
export async function runTirion(options, launch = spawn) {
  const config = await validate(options);
  const { directory, providerProfile, model, reasoningEffort, timeout, signal } = config;
  if (signal?.aborted) return { ...failure('cancelled', false), durationMs: 0 };
  const env = environment();
  if (!env.PATH) return { ...failure('not_found', false), durationMs: 0 };
  // Use Tirion's explicit stdin mode: no prompt in process listings, no CLI shell escapes.
  const args = ['--cd', directory, '--mode', 'build', '--access', 'workspace',
    '--shell-sandbox', 'required', '--prompt-permission-mode', 'fail-on-ask',
    '--build-provider-profile', providerProfile, '--build-base-model', model,
    '--reasoning-effort', reasoningEffort, '--timeout', String(timeout),
    '--format', 'result-json', '--prompt', '-'];
  const start = performance.now();
  let child;
  try {
    child = launch('tirion', args, {
      cwd: directory, shell: false, detached: process.platform !== 'win32',
      env, stdio: ['pipe', 'pipe', 'pipe']
    });
  } catch (error) {
    return { ...failure(error.code === 'ENOENT' ? 'not_found' : 'launch_failed', false),
      durationMs: Math.round(performance.now() - start) };
  }
  const result = await execute(child, config);
  return { ...result, durationMs: Math.round(performance.now() - start) };
}
