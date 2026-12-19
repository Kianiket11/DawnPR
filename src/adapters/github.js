import { jsonClient, ProviderError } from './http.js';

export async function fetchBranchRevision({ repository, branch, host = 'https://api.github.com', ...options }) {
  if (host !== 'https://api.github.com' || typeof repository !== 'string' || !/^[\w-]+\/[\w.-]+$/.test(repository)
    || typeof branch !== 'string' || !/^[\w-][\w./-]*$/.test(branch) || branch.includes('..')) {
    throw new TypeError('Invalid GitHub target');
  }
  const get = jsonClient('GitHub', { ...options, host });
  const data = await get(`/repos/${repository}/branches/${encodeURIComponent(branch)}`);
  if (data?.name !== branch || typeof data.commit?.sha !== 'string' || !/^[a-f0-9]{40}$/.test(data.commit.sha)) {
    throw new ProviderError('GitHub', 'INVALID_RESPONSE', 'malformed branch response');
  }
  return data.commit.sha;
}
