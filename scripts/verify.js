import { parseArgs } from 'node:util';
import { startVerification } from '../src/workflow/verification.js';

const usage = 'Usage: npm run verify -- --repo PATH --run-id REPAIR_RUN_ID --execute [--json] [--timeout SECONDS] [--auth]';

export async function main(args, { env = process.env, output = console, storageDir, fetchImpl, executor, signal } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      repo: { type: 'string' }, 'run-id': { type: 'string' }, timeout: { type: 'string', default: '120' },
      execute: { type: 'boolean' }, json: { type: 'boolean' }, auth: { type: 'boolean' }
    } }));
  } catch {
    output.error(usage);
    return 2;
  }
  const { repo, execute, auth, timeout, json, 'run-id': runId } = values;
  if (!repo || !runId || !execute || !/^[1-9]\d{0,2}$/.test(timeout) || Number(timeout) > 600
    || (auth && !env.GITHUB_TOKEN && !env.SONARQUBE_TOKEN)) {
    output.error(usage);
    return 2;
  }
  try {
    const result = await startVerification({ repo, runId, execute, timeout: Number(timeout) * 1000, signal,
      env, storageDir, fetchImpl, executor, githubToken: auth ? env.GITHUB_TOKEN : undefined,
      sonarToken: auth ? env.SONARQUBE_TOKEN : undefined });
    output.log(json ? JSON.stringify(result) : [result.verificationRunId, result.status, ...result.reasons,
      `Baseline: ${result.baseline?.passed ?? '-'} passed; candidate: ${result.candidate?.passed ?? '-'} passed`,
      'Semantic review pending; SonarQube resolution unverified.'].join('\n'));
    if (result.status === 'regression_passed') return 0;
    return result.status === 'reconciliation_required' ? 4 : 3;
  } catch {
    output.error('Verification unavailable. Check repository, run ID and ownership.');
    return 1;
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  process.exitCode = await main(process.argv.slice(2), { signal: controller.signal });
}
