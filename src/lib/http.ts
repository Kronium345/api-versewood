import { UpstreamFailure } from './errors.js';

export interface BoundedFetchOptions {
  headers?: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  fetchImpl?: typeof fetch;
}

export interface BoundedResponse {
  status: number;
  headers: Headers;
  body: string;
}

/**
 * GET with an abort timeout, no redirects and a hard response-size cap.
 * Redirects are refused (SSRF defence): the provider origin is fixed.
 */
export async function boundedGet(url: URL, opts: BoundedFetchOptions): Promise<BoundedResponse> {
  const f = opts.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(opts.timeoutMs);
  let res: Response;
  try {
    res = await f(url, { method: 'GET', headers: opts.headers, redirect: 'manual', signal });
  } catch (err) {
    const name = (err as { name?: string }).name;
    if (name === 'TimeoutError' || name === 'AbortError') throw new UpstreamFailure('timeout', 'timeout');
    throw new UpstreamFailure('network error', 'network');
  }

  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    throw new UpstreamFailure(`unexpected redirect ${res.status}`, 'invalid', res.status);
  }

  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > opts.maxBytes) {
    await res.body?.cancel();
    throw new UpstreamFailure('response too large', 'too-large', res.status);
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    try {
      // Node web streams are async-iterable; leaving the loop early cancels the stream.
      for await (const value of res.body as unknown as AsyncIterable<Uint8Array>) {
        total += value.byteLength;
        if (total > opts.maxBytes) throw new UpstreamFailure('response too large', 'too-large', res.status);
        chunks.push(value);
      }
    } catch (err) {
      if (err instanceof UpstreamFailure) throw err;
      const name = (err as { name?: string }).name;
      if (name === 'TimeoutError' || name === 'AbortError') throw new UpstreamFailure('timeout', 'timeout');
      throw new UpstreamFailure('network error', 'network');
    }
  }
  return { status: res.status, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') };
}

/** Parse Retry-After (seconds or HTTP date) into whole seconds, bounded. */
export function parseRetryAfter(value: string | null, now: Date = new Date()): number | undefined {
  if (!value) return undefined;
  const secs = /^\d+$/.test(value.trim()) ? Number(value.trim()) : Math.ceil((Date.parse(value) - now.getTime()) / 1000);
  if (!Number.isFinite(secs) || secs < 0) return undefined;
  return Math.min(secs, 24 * 3600);
}
