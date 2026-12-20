// Layer PR reads over the stateful publication double. No live transport fallback.
export function monitoringFixture({ options, server }) {
  const original = options.fetchImpl;
  const calls = [];
  const overrides = {};
  const root = `/repos/${options.repository}`;
  options.fetchImpl = async (url, init) => {
    let kind;
    if (url.pathname === `${root}/pulls/7`) kind = 'pr';
    else if (url.pathname === `${root}/actions/runs`) kind = 'github';
    else if (url.pathname === '/api/qualitygates/project_status' && url.searchParams.has('pullRequest')) kind = 'sonar';
    else return original(url, init);
    calls.push({ url, init, kind });
    const pr = { ...server.pulls[0], merged: false, body: 'private-diagnostic', html_url: 'private-link' };
    const run = {  id: 17, workflow_id: 2, run_number: 3, run_attempt: 1, event: 'pull_request',
      path: '.github/workflows/build.yml',
      status: 'completed', conclusion: 'success', repository: pr.base.repo, head_repository: pr.head.repo,
      head_branch: pr.head.ref, head_sha: server.head, pull_requests: [{ number: pr.number }],
      updated_at: '2026-01-01T00:00:00Z', name: 'private-workflow', html_url: 'private-link' };
    const gate = { status: 'OK', revision: server.head, analysisDate: run.updated_at,
      pullRequest: '7', projectKey: options.projectKey, conditions: ['private-condition'] };
    if (overrides[kind]) return overrides[kind]({ pr, run, gate });
    if (kind === 'pr') return Response.json(pr);
    if (kind === 'github') return runs(run);
    return Response.json({ projectStatus: gate });
  };
  return { calls, overrides };
}

export function runs(...workflow_runs) {
  return Response.json({ total_count: workflow_runs.length, workflow_runs });
}