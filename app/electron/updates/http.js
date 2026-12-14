// One small GET with a time limit and a size limit. The fetch function is injected (net.fetch in the app).
import { UpdateError } from './errors.js';

export const REQUEST_TIMEOUT_MS = 20_000;

const reason = (error) => [error?.message, error?.cause?.code, error?.cause?.message].filter(Boolean).join(': ') || 'unknown error';

/**
 * Returns the body as a Buffer. Throws UpdateError: offline (the request or the body failed, or timed
 * out), unavailable (HTTP status other than 200, or more than maxBytes).
 */
export async function fetchLimited({ fetch: fetchFn, url, maxBytes, signal, headers = {}, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  try {
    response = await fetchFn(url, { headers, signal: combined });
  } catch (error) {
    throw new UpdateError('offline', reason(error));
  }
  const discard = () => response.body?.cancel?.().catch(() => {});
  if (response.status !== 200) {
    discard();
    throw new UpdateError('unavailable', `HTTP ${response.status} for ${url}`);
  }
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    discard();
    throw new UpdateError('unavailable', `${url} is larger than ${maxBytes} bytes`);
  }
  try {
    if (!response.body?.getReader) {
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > maxBytes) throw new UpdateError('unavailable', `${url} is larger than ${maxBytes} bytes`);
      return bytes;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        reader.cancel().catch(() => {});
        throw new UpdateError('unavailable', `${url} is larger than ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } catch (error) {
    if (error instanceof UpdateError) throw error;
    throw new UpdateError('offline', reason(error));
  }
}
