import { parseArgs } from 'node:util';
import { startPublication, publicationStatus } from '../src/workflow/publishing.js';

const usage = 'Usage: npm run publish:repair -- --repo PATH --run-id REPAIR_RUN_ID (--execute | --status) [--timeout SECONDS] [--json] (requires GITHUB_TOKEN)';

export async function main(args, { env = process.env, output = console, storageDir, fetchImpl, signal } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      repo: { type: 'string' }, 'run-id': { type: 'string' }, timeout: { type: 'string', default: '15' },
      execute: { type: 'boolean' },
      status: { type: 'boolean' },
      json: { type: 'boolean' }
    } }));
  } catch {
    output.error(usage);
    return 2;
  }
  const { repo, execute, status, timeout, json, 'run-id': runId } = values;

  if (!repo || !runId || Boolean(execute) === Boolean(status)
    || !env.GITHUB_TOKEN || !/^[1-9]\d{0,2}$/.test(timeout)
    || Number(timeout) > 300) {
    output.error(usage);
    return 2;
  }
  try {
    const action = status ? publicationStatus : startPublication;
    const result = await action({
      repo, runId, execute, env, storageDir, fetchImpl,
      signal, timeout: Number(timeout) * 1000
    });
    output.log(json ? JSON.stringify(result) : [result.publicationRunId, result.status,
      result.pullUrl && `${result.pullUrl} — human review required`].filter(Boolean).join('\n'));
    if (['published', 'remote_confirmed', 'not_started'].includes(result.status)) return 0;
    return result.status === 'rejected' ? 3 : 4;
  } catch {
    output.error('Publication unavailable. Check credentials, run ID and ownership.');
    return 1;
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  process.exitCode = await main(process.argv.slice(2), { signal: controller.signal });
}