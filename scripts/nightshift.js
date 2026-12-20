import { parseArgs } from 'node:util';
import { resumeNightshift, startNightshift } from '../src/workflow/nightshift.js';

const usage = 'Usage: npm run nightshift -- --repo PATH (--repository OWNER/REPO --project KEY --branch NAME --baseline FULL_SHA | --resume RUN_ID) --execute [--publish] [--json]';

export async function main(args, { env = process.env, output = console, storageDir, signal, fetchImpl, tirion, executor } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      repo: { type: 'string' }, repository: { type: 'string' }, project: { type: 'string' },
      branch: { type: 'string' }, baseline: { type: 'string' }, resume: { type: 'string' },
      execute: { type: 'boolean' }, publish: { type: 'boolean' }, json: { type: 'boolean' }
    } }));
  } catch {
    output.error(usage);
    return 2;
  }
  const { repo, repository, project, branch, baseline, resume, execute, publish, json } = values;
  if (!repo || !execute || (publish && !env.GITHUB_TOKEN) || resume === ''
    || (!resume && !(repository && project && branch && baseline))) {
    output.error(usage);
    return 2;
  }
  try {
    const action = resume ? resumeNightshift : startNightshift;
    const result = await action({ repo, repository, projectKey: project, branch, baselineCommit: baseline,
      runId: resume, execute, publish, env, storageDir, signal, fetchImpl, tirion, executor });
    output.log(json ? JSON.stringify(result) : [result.runId, result.status, ...result.reasons,
      result.stages.publication.pullUrl].filter(Boolean).join(' '));
    if (result.status === 'reconciliation_required') return 4;
    if (result.status === 'rejected') return 3;
    return result.status === 'failed' ? 1 : 0;
  } catch {
    output.error('Nightshift unavailable. Check authorization, target, evidence and ownership.');
    return 1;
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  process.exitCode = await main(process.argv.slice(2), { signal: controller.signal });
}
