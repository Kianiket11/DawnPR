import { parseArgs } from 'node:util';
import { fetchSonarIssues, fetchQualityGate } from '../src/adapters/sonarqube.js';

const usage = 'Usage: npm run discover -- --project KEY --branch NAME [--host HTTPS_ORIGIN] [--auth] [--json]';

function summary({ projectKey, branch, findings, qualityGate }) {
  const lines = [`Project: ${projectKey}  Branch: ${branch}`, `Unresolved findings: ${findings.length}`];
  let minutes = 0;
  let unknown = 0;
  for (const [rule, issues] of Map.groupBy(findings, item => item.rule)) {
    lines.push(`${rule} (${issues.length})`);
    for (const [path, group] of Map.groupBy(issues, item => item.filePath)) {
      lines.push(`  ${path} (${group.length})`);
      for (const { line, severity, type, effortMinutes } of group) {
        const estimate = effortMinutes === null ? 'unknown' : `${effortMinutes} min`;
        lines.push(`    line ${line ?? 'unknown'}: ${severity} ${type}, ${estimate}`);
        if (effortMinutes === null) unknown++;
        else minutes += effortMinutes;
      }
    }
  }
  lines.push(`Estimated remediation: ${minutes} min${unknown ? ` (+ ${unknown} unknown)` : ''}`,
    `Quality gate: ${qualityGate.status}`, `Failed conditions: ${qualityGate.failedConditions.length}`);
  for (const { metricKey, comparator, errorThreshold, actualValue } of qualityGate.failedConditions) {
    lines.push(`  ${metricKey}: ${actualValue} ${comparator} ${errorThreshold}`);
  }
  // Keep each label on one terminal line. Never render free-form issue messages.
  return lines.map(line => line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?')).join('\n');
}

export async function main(args, { env = process.env, fetchImpl = globalThis.fetch, output = console } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      project: { type: 'string' }, branch: { type: 'string' }, host: { type: 'string' },
      auth: { type: 'boolean' }, json: { type: 'boolean' }
    } }));
  } catch {
    // parseArgs diagnostics can include arbitrary command-line input.
    output.error(usage);
    return 2;
  }
  const { project: projectKey, branch, host, auth, json } = values;
  if (!projectKey || !branch) {
    output.error(usage);
    return 2;
  }
  if (auth && !env.SONARQUBE_TOKEN) {
    output.error('--auth requires SONARQUBE_TOKEN');
    return 2;
  }
  const options = { host, projectKey, branch, fetchImpl, token: auth ? env.SONARQUBE_TOKEN : undefined };
  try {
    const findings = await fetchSonarIssues(options);
    const qualityGate = await fetchQualityGate(options);
    const report = { projectKey, branch, total: findings.length, findings, qualityGate };
    output.log(json ? JSON.stringify(report) : summary(report));
    return 0;
  } catch (error) {
    output.error(error.message);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
