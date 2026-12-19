import { parseArgs } from 'node:util';
import { startPlanning, resumePlanning } from '../src/workflow/planning.js';

const usage = 'Usage: npm run plan -- --repo PATH --repository OWNER/REPO --project KEY --branch NAME --baseline SHA [--auth] [--json] [--resume RUN_ID]';

function summary({ plan, runId, checkpoint }) {
  const finding = plan.selectedFinding;
  return [
    `Repository: ${plan.repository} (${plan.branch})`, `Baseline verified: ${plan.baselineCommit} (local, GitHub, SonarQube)`,
    `Analysis: ${plan.projectKey} / ${plan.analysis.key} at ${plan.analysis.timestamp}`,
    `Discovered: ${plan.totalDiscovered}  Eligible: ${plan.eligibleCount}`,
    finding ? `Selected: ${finding.issueKey} ${finding.rule} ${finding.severity} ${finding.filePath}:${finding.line}` : 'No eligible findings',
    `Limits: ${plan.maxChangedFiles} file, ${plan.maxChangedLines} changed lines`,
    `Quality gate: ${plan.qualityGate.status} (${plan.qualityGate.failedCount} failed conditions)`,
    `Run: ${runId}  Checkpoint ${checkpoint.checkpointNumber}: ${checkpoint.filePath}`,
    'Planning complete only. No repair or repair verification performed. Revalidate before execution.'
  ].join('\n');
}

export async function main(args, { env = process.env, fetchImpl = globalThis.fetch, storageDir, output = console } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      repo: { type: 'string' }, repository: { type: 'string' }, project: { type: 'string' },
      branch: { type: 'string' }, baseline: { type: 'string' }, resume: { type: 'string' },
      auth: { type: 'boolean' }, json: { type: 'boolean' }
    } }));
  } catch {
    output.error(usage);
    return 2;
  }
  const { repo, repository, project, branch, baseline, auth, json, resume } = values;
  if (!repo || !repository || !project || !branch || !baseline || resume === ''
    || (auth && !env.GITHUB_TOKEN && !env.SONARQUBE_TOKEN)) {
    output.error(usage);
    return 2;
  }
  try {
    const run = resume ? resumePlanning : startPlanning;
    const result = await run({ repo, repository, projectKey: project, branch, baselineCommit: baseline,
      runId: resume, env, storageDir, fetchImpl, githubToken: auth ? env.GITHUB_TOKEN : undefined,
      sonarToken: auth ? env.SONARQUBE_TOKEN : undefined });
    output.log(json ? JSON.stringify(result) : summary(result));
    return 0;
  } catch {
    output.error('Planning failed. Check repository identity, baseline, providers and checkpoint state.');
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
