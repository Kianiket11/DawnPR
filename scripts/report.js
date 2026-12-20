import fs from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { aggregateReport } from '../src/report/aggregate.js';
import { renderReport } from '../src/report/render.js';
import { publish } from '../src/report/publish.js';
import { ruleDescription } from '../src/workflow/planner.js';

const TEMPLATE = fileURLToPath(new URL('../templates/morning-report.html', import.meta.url));
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const READ_FAILED = 'Report unavailable. Check --run-id and evidence integrity.';
const WRITE_FAILED = 'Morning report publication failed. Check the private output directory before retrying.';

function readTemplate(path) {
  const stat = fs.lstatSync(path);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Invalid template');
  return fs.readFileSync(path, 'utf8');
}

export function main(args, { storageDir, reportsDir = 'reports', templatePath = TEMPLATE, aggregate = aggregateReport, output = console } = {}) {
  let report;
  let values;
  try {
    ({ values } = parseArgs({ args, options: { 'run-id': { type: 'string', multiple: true }, json: { type: 'boolean' }, html: { type: 'boolean' } } }));
    if (values['run-id']?.length !== 1 || (values.json && values.html)) throw new Error('Invalid arguments');
    const [runId] = values['run-id'];
    if (values.html && !RUN_ID.test(runId)) throw new Error('Invalid arguments');
    report = aggregate({ storageDir, runId });
    if (report.session.runId !== runId) throw new Error('Mismatched session');
    if (!values.html) {
      const { session, repairs, warnings, completedCycles, publications } = report;
      output.log(values.json ? JSON.stringify(report) : [
        `${session.runId}: ${session.terminationReason ?? 'incomplete'} (${session.evidence})`,
        `${completedCycles} cycles, ${repairs.attempted} attempts, ${repairs.verified} regression verified, ${publications.filter(p => p.origin === 'session').length} published`,
        ...warnings
      ].join('\n'));
      return 0;
    }
  } catch {
    output.error(READ_FAILED);
    return 1;
  }
  const { runId } = report.session;
  try {
    const html = renderReport(report, readTemplate(templatePath), { ruleDescription });
    publish(reportsDir, storageDir ?? 'runs', runId, { 'morning-report.html': html, 'report.json': `${JSON.stringify(report)}\n` });
  } catch {
    output.error(WRITE_FAILED);
    return 1;
  }
  const shown = relative(process.cwd(), join(resolve(reportsDir), runId, 'morning-report.html'));
  const location = shown.startsWith('..') || isAbsolute(shown) ? join(basename(resolve(reportsDir)), runId, 'morning-report.html') : shown;
  output.log(`Morning report written: ${location} (+ report.json)`);
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
