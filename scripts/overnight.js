import { parseArgs } from 'node:util';
import { startOvernight, resumeOvernight } from '../src/workflow/overnight.js';

const usage = 'Usage: npm run overnight -- --repo PATH (--repository OWNER/REPO --project KEY --branch NAME --baseline FULL_SHA | --resume RUN_ID) --execute [--duration 6h] [--interval 15m] [--max-attempts N] [--max-usd-micros N] [--max-tokens N] [--publish] [--json]';

function number(text, time = false) {
  if (text === undefined) return undefined;
  const match = /^(\d+)(s|m|h)?$/.exec(text);
  if (!match || (!time && match[2])) throw new Error('Invalid limit');
  const value = Number(match[1]) * (time ? { s: 1000, m: 60000, h: 3600000 }[match[2] ?? 's'] : 1);
  if (!Number.isSafeInteger(value) || (time && !value)) throw new Error('Invalid limit');
  return value;
}

export async function main(args, { env = process.env, output = console, storageDir, signal, now, sleep,
  fetchImpl, tirion, executor } = {}) {
  let request, resume, json;
  try {
    const fields = ['repo', 'repository', 'project', 'branch', 'baseline', 'resume', 'duration', 'interval',
      'max-attempts', 'max-usd-micros', 'max-tokens'];
    const { values } = parseArgs({ args, options: {
      ...Object.fromEntries(fields.map(name => [name, { type: 'string' }])),
      execute: { type: 'boolean' }, publish: { type: 'boolean' }, json: { type: 'boolean' }
    } });
    const { repo, repository, project, branch, baseline, execute, publish } = values;
    ({ resume, json } = values);
    if (!repo || !execute || (publish && !env.GITHUB_TOKEN) || resume === ''
      || (!resume && !(repository && project && branch && baseline))) throw new Error('Missing authorization');
    request = { repo, repository, projectKey: project, branch, baselineCommit: baseline, runId: resume,
      durationMs: number(values.duration, true), intervalMs: number(values.interval, true),
      maxAttempts: number(values['max-attempts']), maxUsdMicros: number(values['max-usd-micros']),
      maxTokens: number(values['max-tokens']), execute, publish, env, storageDir, signal, now, sleep, fetchImpl, tirion, executor };
  } catch {
    output.error(usage);
    return 2;
  }
  try {
    const result = await (resume ? resumeOvernight : startOvernight)(request);
    output.log(json ? JSON.stringify(result) : `${result.runId}: ${result.stopReason}, ${result.completedCycles} cycles, ${result.usage.attempts} repair attempts`);
    if (result.status === 'reconciliation_required') return 4;
    return result.status === 'cancelled' ? 130 : 0;
  } catch {
    output.error('Overnight unavailable. Check authorization, limits, storage and ownership.');
    return 1;
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  process.exitCode = await main(process.argv.slice(2), { signal: controller.signal });
}
