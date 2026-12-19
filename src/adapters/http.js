const maxBytes = 2 * 1024 * 1024;

export class ProviderError extends Error {
  constructor(service, code, message) {
    super(`${service}: ${message}`);
    this.code = code;
  }
}

// Only adapter-defined paths are accepted; no redirects or caller-provided headers.
export function jsonClient(service, { host, token, timeout = 15000, signal, fetchImpl = globalThis.fetch }) {
  if (typeof host !== 'string' || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(host) || !URL.canParse(host)) {
    throw new TypeError(`Invalid ${service} HTTPS host`);
  }
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 300000 || typeof fetchImpl !== 'function'
    || (signal !== undefined && !(signal instanceof AbortSignal))
    || (token !== undefined && (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token)))) {
    throw new TypeError(`Invalid ${service} options`);
  }
  const error = (code, message) => new ProviderError(service, code, message);
  return async (path, params = {}) => {
    const url = new URL(path, host);
    if (url.origin !== new URL(host).origin) throw new TypeError('Invalid provider origin');
    url.search = new URLSearchParams(params);
    const headers = { Accept: 'application/json' };
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;
    const controller = new AbortController();
    const cancel = () => controller.abort(error('CANCELLED', 'request cancelled'));
    if (signal?.aborted) cancel();
    controller.signal.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(error('TIMEOUT', 'request timed out')), timeout);
    const stopped = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    try {
      const request = readResponse(fetchImpl, url, { method: 'GET', headers, redirect: 'error', signal: controller.signal }, error);
      return await Promise.race([request, stopped]);
    } catch (failure) {
      if (controller.signal.aborted) throw controller.signal.reason;
      if (failure instanceof ProviderError) throw failure;
      throw error('NETWORK', 'request failed');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      controller.abort();
    }
  };
}

async function readResponse(fetchImpl, url, init, error) {
  const { status, body, headers, redirected } = await fetchImpl(url, init);
  if (redirected || (status >= 300 && status < 400)) throw error('REDIRECT', 'redirect rejected');
  if (!Number.isInteger(status) || status < 100 || status > 599) throw error('INVALID_RESPONSE', 'malformed response');
  if (status !== 200) throw error(`HTTP_${status}`, `HTTP ${status}`);
  if (typeof body?.getReader !== 'function') throw error('INVALID_RESPONSE', 'malformed response');
  const tooLarge = error('SIZE_LIMIT', 'response too large');
  if (Number(headers.get('content-length')) > maxBytes) throw tooLarge;
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      reader.cancel().catch(() => {});
      throw tooLarge;
    }
    chunks.push(value);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw error('INVALID_JSON', 'invalid JSON');
  }
}
