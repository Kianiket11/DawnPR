// Development-only: synthetic reports never read execution storage.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { renderReport } from '../src/report/render.js';
import { ruleDescription } from '../src/workflow/planner.js';
import { failureReport, historicalReport, reconciliationReport, multiReport } from '../test-support/report-fixtures.js';

const template = fs.readFileSync(fileURLToPath(new URL('../templates/morning-report.html', import.meta.url)), 'utf8');
const out = '.preview';
if (process.argv.length !== 2) throw new Error('Run without arguments to generate .preview/');
if (!fs.lstatSync(out, { throwIfNoEntry: false })) fs.mkdirSync(out, { mode: 0o700 });
if (!fs.lstatSync(out).isDirectory()) throw new Error('Unsafe preview directory');
const reports = { demo: multiReport(), 'demo-failure': failureReport(),
  'demo-reconciliation': reconciliationReport(), 'demo-historical': historicalReport() };
for (const [name, report] of Object.entries(reports)) {
  const path = join(out, `${name}.html`);
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024
    || !fs.readFileSync(path, 'utf8').includes('DEMO DATA — NOT LIVE EXECUTION EVIDENCE'))) {
    throw new Error('Unrecognized preview file');
  }
  const temp = `${path}.${process.pid}.tmp`;
  fs.writeFileSync(temp, renderReport(report, template, { ruleDescription, demo: true }), { flag: 'wx', mode: 0o600 });
  fs.renameSync(temp, path);
}
console.log(`DEMO DATA previews written to ${out}`);
