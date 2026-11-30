import { describe, expect, it } from 'vitest';
import { AppError, UpstreamFailure } from '../../src/lib/errors.js';
import { parseRetryAfter } from '../../src/lib/http.js';
import { silentLogger } from '../../src/lib/logger.js';
import { ApiBibleClient } from '../../src/modules/scripture/provider.js';
import { MemoryQuotaStore, QuotaGuard } from '../../src/modules/scripture/quota.js';

type Handler = (url: URL, init: RequestInit) => Promise<Response> | Response;

function setup(handler: Handler, opts: { budget?: number; maxBytes?: number; timeoutMs?: number } = {}) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const store = new MemoryQuotaStore();
  const fetchImpl = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  let now = 0;
  const client = new ApiBibleClient(
    {
      baseUrl: 'https://rest.api.bible/v1',
      apiKey: 'secret-key',
      fetchImpl,
      sleep: () => Promise.resolve(),
      now: () => now,
      maxBytes: opts.maxBytes ?? 1024,
      timeoutMs: opts.timeoutMs ?? 50,
      breakerThreshold: 2,
      breakerCooldownMs: 1000,
    },
    new QuotaGuard(store, opts.budget ?? 100),
    silentLogger(),
  );
  return { client, calls, store, advance: (ms: number) => (now += ms) };
}

const used = (store: MemoryQuotaStore) => [...store.counts.values()].reduce((a, b) => a + b, 0);

describe('ApiBibleClient', () => {
  it('calls the fixed passage endpoint with server-side api-key and json options', async () => {
    const { client, calls, store } = setup(() => Response.json({ ok: true }));
    await expect(client.fetchPassage('abc-123', 'MRK.4.35-MRK.4.41')).resolves.toEqual({ ok: true });
    const { url, init } = calls[0]!;
    expect(url.origin + url.pathname).toBe('https://rest.api.bible/v1/bibles/abc-123/passages/MRK.4.35-MRK.4.41');
    expect(url.searchParams.get('content-type')).toBe('json');
    expect(url.searchParams.get('include-titles')).toBe('false');
    expect(url.searchParams.get('include-notes')).toBe('false');
    expect((init.headers as Record<string, string>)['api-key']).toBe('secret-key');
    expect(init.redirect).toBe('manual');
    expect(used(store)).toBe(1);
  });

  it('refuses arbitrary provider paths', async () => {
    const { client, calls } = setup(() => Response.json({}));
    await expect(client.fetchPassage('../admin', 'MRK.4.35')).rejects.toBeInstanceOf(UpstreamFailure);
    await expect(client.fetchPassage('abc', 'MRK.4.35/../../x')).rejects.toBeInstanceOf(UpstreamFailure);
    expect(calls).toHaveLength(0);
  });

  it('retries transient failures once and counts every attempt against quota', async () => {
    let n = 0;
    const { client, calls, store } = setup(() => (++n === 1 ? new Response('oops', { status: 503 }) : Response.json({ ok: 1 })));
    await expect(client.fetchPassage('abc', 'MRK.4.35')).resolves.toEqual({ ok: 1 });
    expect(calls).toHaveLength(2);
    expect(used(store)).toBe(2);
  });

  it('does not retry non-transient 4xx', async () => {
    const { client, calls } = setup(() => new Response('nope', { status: 404 }));
    await expect(client.fetchPassage('abc', 'MRK.4.35')).rejects.toMatchObject({ kind: 'status', status: 404 });
    expect(calls).toHaveLength(1);
  });

  it('surfaces upstream 429 with Retry-After without retrying', async () => {
    const { client, calls } = setup(() => new Response('slow down', { status: 429, headers: { 'retry-after': '120' } }));
    await expect(client.fetchPassage('abc', 'MRK.4.35')).rejects.toMatchObject({ status: 429, retryAfterSeconds: 120 });
    expect(calls).toHaveLength(1);
  });

  it('times out slow responses', async () => {
    const { client } = setup(
      (_u, init) =>
        new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })));
        }),
    );
    await expect(client.fetchPassage('abc', 'MRK.4.35')).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('enforces the response size limit', async () => {
    const { client } = setup(() => new Response('x'.repeat(5000), { status: 200 }), { maxBytes: 1000 });
    await expect(client.fetchPassage('abc', 'MRK.4.35')).rejects.toMatchObject({ kind: 'too-large' });
  });

  it('refuses redirects', async () => {
    const { client } = setup(() => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }));
    await expect(client.fetchPassage('abc', 'MRK.4.35')).rejects.toMatchObject({ kind: 'invalid' });
  });

  it('rejects invalid JSON', async () => {
    const { client } = setup(() => new Response('<html>', { status: 200 }));
    await expect(client.fetchPassage('abc', 'MRK.4.35')).rejects.toMatchObject({ kind: 'invalid' });
  });

  it('stops before calling upstream when quota is exhausted', async () => {
    const { client, calls } = setup(() => Response.json({}), { budget: 0 });
    await expect(client.fetchPassage('abc', 'MRK.4.35')).rejects.toMatchObject({ status: 429, code: 'QUOTA_EXCEEDED' });
    expect(calls).toHaveLength(0);
  });

  it('opens the circuit after repeated transient failures and recovers after cooldown', async () => {
    const { client, calls, advance } = setup(() => new Response('down', { status: 500 }));
    await expect(client.fetchPassage('abc', 'MRK.4.35')).rejects.toBeInstanceOf(UpstreamFailure);
    await expect(client.fetchPassage('abc', 'MRK.4.35')).rejects.toBeInstanceOf(UpstreamFailure);
    const before = calls.length;
    const err = await client.fetchPassage('abc', 'MRK.4.35').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).status).toBe(503);
    expect(calls.length).toBe(before);
    advance(1001);
    await expect(client.fetchPassage('abc', 'MRK.4.35')).rejects.toBeInstanceOf(UpstreamFailure);
    expect(calls.length).toBeGreaterThan(before);
  });

  it('parses Retry-After seconds and dates', () => {
    expect(parseRetryAfter('30')).toBe(30);
    expect(parseRetryAfter(new Date(Date.UTC(2026, 0, 1, 0, 1)).toUTCString(), new Date(Date.UTC(2026, 0, 1)))).toBe(60);
    expect(parseRetryAfter('garbage')).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});
