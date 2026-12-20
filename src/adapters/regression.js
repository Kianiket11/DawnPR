import { spawn } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';

// A parent-process reporter, not TAP text from a test's stdout. Never forward test logs.
export async function* report(events) {
  for await (const { type, data } of events) {
    if (type === 'test:pass' && data.details.type === 'test' && data.line > 0 && !data.skip && !data.todo) {
      yield JSON.stringify([data.file, data.line, data.name]) + '\n';
    }
    if (type === 'test:summary' && !data.file) yield JSON.stringify(data.counts) + '\n';
  }
}
const reporter = `data:text/javascript,${encodeURIComponent(`export default ${report.toString()}`)}`;
const docker = ['--host', 'unix:///var/run/docker.sock'];
const env = { PATH: '/usr/bin:/bin:/usr/local/bin', HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent' };

function command(launch, args, timeout, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve({ error: 'CANCELLED' });
    const child = launch('docker', [...docker, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let size = 0, error;
    function stop(reason) {
      error ??= reason;
      child.kill('SIGKILL');
    }
    const cancel = () => stop('CANCELLED');
    const timer = setTimeout(() => stop('TIMEOUT'), timeout);
    signal?.addEventListener('abort', cancel, { once: true });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => {
        size += chunk.length;
        if (size > 512 * 1024) stop('OUTPUT_LIMIT');
        else if (stream === child.stdout) chunks.push(chunk);
      });
      stream.on('error', () => stop('ISOLATION_UNAVAILABLE'));
    }
    child.on('error', () => { error ??= 'ISOLATION_UNAVAILABLE'; });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve({ error, code, output: Buffer.concat(chunks).toString().trim() });
    });
  });
}

function parse(result) {
  if (result.error) return { error: result.error };
  try {
    const rows = result.output.split('\n').map(line => JSON.parse(line));
    const { tests, passed, failed, skipped, todo, cancelled } = rows.pop();
    if (rows.length !== passed || rows.some(row => !Array.isArray(row) || row.length !== 3)) throw new Error();
    const suite = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    return { tests, passed, failed, skipped, todo, cancelled, suite, exitCode: result.code };
  } catch {
    return { error: 'INVALID_REPORT' };
  }
}

// Trusted provisioning is offline and separate. The immutable local image contains
// /node_modules, never a host dependency tree. No pull, build or lifecycle scripts.
export function isolatedExecutor(image, launch = spawn) {
  return async ({ workspace, lockDigest, timeout, signal }) => {
    const unavailable = { error: 'ISOLATION_UNAVAILABLE' };
    if (!/^sha256:[a-f0-9]{64}$/.test(image) || /[,\r\n]/.test(workspace)) return unavailable;
    const deadline = Date.now() + timeout;
    const run = args => command(launch, args, Math.max(1, deadline - Date.now()), signal);
    const metadata = await run(['image', 'inspect', '--format', '{{json .Config}}', image]);
    if (metadata.error) return { error: metadata.error };
    if (metadata.code !== 0) return unavailable;
    let config;
    try { config = JSON.parse(metadata.output); } catch { return unavailable; }
    if (config?.Labels?.['dawnpr.lock.sha256'] !== lockDigest || config.Volumes) return { error: 'DEPENDENCY_MISMATCH' };
    const name = `dawnpr-${randomUUID()}`;
    const created = await run(['create', '--pull=never', '--name', name, '--network=none', '--read-only',
      '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534', '--pids-limit=64',
      '--memory=512m', '--memory-swap=512m', '--cpus=1', '--ulimit=nofile=256:256', '--log-driver=none', '--no-healthcheck',
      '--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=32m', '--tmpfs=/suite/.git:ro,noexec,nosuid,nodev,size=1m',
      '--mount', `type=bind,src=${workspace},dst=/suite,readonly`, '--workdir=/suite',
      '--entrypoint=/usr/bin/env', image, '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'HOME=/tmp',
      '/usr/bin/timeout', '--signal=KILL', `${Math.ceil(timeout / 1000)}s`,
      '/usr/local/bin/node', '--test', '--test-concurrency=1', `--test-reporter=${reporter}`]);
    let result = created.error ? { error: created.error } : unavailable;
    if (created.code === 0 && !created.error) {
      try {
        result = parse(await run(['start', '--attach', name]));
      } catch {
        result = unavailable;
      }
    }
    // Killing the CLI does not kill the container. Remove by generated name and
    // require confirmation before the workflow may delete the bind mount.
    const removed = await command(launch, ['rm', '--force', name], 10000);
    if (removed.code !== 0 || removed.error) return { error: 'TERMINATION_UNCONFIRMED' };
    return result;
  };
}
