import { parseArgs } from 'node:util';
import { startRepair } from '../src/workflow/repair.js';

const usage = 'Usage: npm run repair -- --repo PATH --repository OWNER/REPO --project KEY --branch NAME --baseline SHA --execute [--timeout SECONDS] [--auth] [--json]';

function summary(result) {
  const { selectedFinding: issue, execution, policy, artifact } = result;
  const lines = [`Run: ${result.runId}  Checkpoint: ${result.checkpointNumber}`, `Outcome: ${result.status}`];
  if (result.baselineCommit) lines.push(`Verified baseline: ${result.repository} ${result.baselineCommit}`);
  if (issue) lines.push(`Finding: ${issue.issueKey} ${issue.rule} ${issue.filePath}:${issue.line}`);
  if (execution) lines.push(`Tirion: ${execution.classification}, ${execution.durationMs ?? 'unknown'} ms`,
    `Usage: ${JSON.stringify(execution.usage)}`);
  if (policy) lines.push(`Policy: ${policy.approved ? 'within limits' : policy.reasons.join(', ')}`,
    `Files: ${policy.changedFiles}  Lines: +${policy.addedLines} -${policy.deletedLines} (${policy.totalChangedLines})`);
  if (artifact) lines.push(`Candidate: ${artifact.path}  SHA-256: ${artifact.sha256}`);
  lines.push(`Cleanup: ${result.cleanup}. Verification pending; no semantic or regression approval.`);
  return lines.join('\n');
}

export async function main(args, { env = process.env, output = console, fetchImpl, tirion, storageDir, signal } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      repo: { type: 'string' }, repository: { type: 'string' }, project: { type: 'string' },
      branch: { type: 'string' }, baseline: { type: 'string' }, timeout: { type: 'string', default: '120' },
      execute: { type: 'boolean' }, auth: { type: 'boolean' }, json: { type: 'boolean' }
    } }));
  } catch {
    output.error(usage);
    return 2;
  }
  const { repo, repository, project, branch, baseline, execute, timeout, auth, json } = values;
  if (!execute || !repo || !repository || !project || !branch || !baseline || !/^[1-9]\d*$/.test(timeout)
    || Number(timeout) > 86400 || (auth && !env.GITHUB_TOKEN && !env.SONARQUBE_TOKEN)) {
    output.error(usage);
    return 2;
  }
  try {
    const result = await startRepair({ repo, repository, projectKey: project, branch, baselineCommit: baseline,
      execute, tirionTimeout: Number(timeout), signal, env, fetchImpl, tirion, storageDir,
      githubToken: auth ? env.GITHUB_TOKEN : undefined, sonarToken: auth ? env.SONARQUBE_TOKEN : undefined });
    output.log(json ? JSON.stringify(result) : summary(result));
    if (result.cleanup === 'failed' || result.status === 'reconciliation_required') return 4;
    if (result.status === 'rejected') return 3;
    return result.status === 'failed' ? 1 : 0;
  } catch {
    output.error('Repair failed. Check authorization, baseline, providers and run storage.');
    return 1;
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  process.exitCode = await main(process.argv.slice(2), { signal: controller.signal });
}
