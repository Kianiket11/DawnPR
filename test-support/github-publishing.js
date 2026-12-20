// Stateful GitHub REST double. Expected object IDs come from an independent fixture index.
export function githubFixture(repository, baseline, blob, tree) {
  const calls = [];
  const writes = [];
  const state = { base: baseline, pulls: [], calls, writes };
  const ref = () => ({ ref: state.ref, object: { type: 'commit', sha: state.head } });
  const created = data => Response.json(data, { status: 201 });
  const conflict = () => new Response('sensitive server detail', { status: 422 });
  function handle(path, method, body) {
    if (path === '/branches/main') return Response.json({ name: 'main', commit: { sha: state.base } });
    if (path.startsWith('/git/ref/heads/')) return state.head ? Response.json(ref()) : new Response('', { status: 404 });
    if (path === '/pulls' && method === 'GET') return Response.json(state.pulls);
    if (path === '/git/refs') {
      if (state.head) return conflict();
      state.head = body.sha;
      state.ref = body.ref;
      return created(ref());
    }
    if (path === '/git/blobs') return created({ sha: blob });
    if (path === '/git/trees') return created({ sha: tree });
    if (path === '/git/commits') {
      state.commit = { sha: 'c'.repeat(40), tree: { sha: body.tree }, message: body.message,
        parents: body.parents.map(sha => ({ sha })) };
      return created(state.commit);
    }
    if (path.startsWith('/git/commits/')) return Response.json(state.commit ?? {});
    if (path.startsWith('/git/refs/heads/')) {
      if (method !== 'PATCH' || body.force !== false || state.head !== baseline) return conflict();
      state.head = body.sha;
      return Response.json(ref());
    }
    if (path === '/pulls' && method === 'POST') {
      if (state.pulls.length) return conflict();
      const repo = { full_name: repository };
      const pull = { ...body, state: 'open', number: 7, head: { repo, ref: body.head, sha: state.head },
        base: { repo, ref: body.base } };
      state.pulls.push(pull);
      return created(pull);
    }
    return conflict();
  }
  state.fetchImpl = async (url, init) => {
    const path = url.pathname.slice(`/repos/${repository}`.length);
    const { method } = init;
    const body = init.body && JSON.parse(init.body);
    const call = { url, path, method, body, init };
    calls.push(call);
    if (method !== 'GET') writes.push(call);
    if (state.before) {
      const response = await state.before(call);
      if (response) return response;
    }
    const response = handle(path, method, body);
    if (state.lose === path && method !== 'GET') throw new Error('sensitive transport detail');
    return response;
  };
  return state;
}
