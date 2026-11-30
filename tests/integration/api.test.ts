import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { errorEnvelopeSchema, storyListSchema, storyManifestSchema, scripturePassageSchema } from '../../src/contracts/v1.js';
import { UpstreamFailure } from '../../src/lib/errors.js';
import { FIXTURE_TRANSLATION, FixtureScriptureProvider } from '../../src/modules/scripture/fixtures.js';
import { MemoryScriptureCache } from '../../src/modules/scripture/cache.js';
import type { ScriptureProvider } from '../../src/modules/scripture/provider.js';
import { buildTestApp, captureLogger, fixtureStory, storyRow, testConfig, withId } from '../helpers.js';

const { manifest } = await fixtureStory();

function expectError(res: request.Response, status: number, code: string) {
  expect(res.status).toBe(status);
  expect(errorEnvelopeSchema.safeParse(res.body).success).toBe(true);
  expect(res.body.error.code).toBe(code);
  expect(res.body.error.requestId).toBe(res.headers['x-request-id']);
  expect(JSON.stringify(res.body)).not.toMatch(/stack|at .*\.ts|secret/i);
}

describe('health', () => {
  it('returns ok without touching dependencies', async () => {
    const { app } = await buildTestApp({ provider: null, readiness: () => Promise.reject(new Error('db down')) });
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { status: 'ok' } });
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('readiness reports 503 without details when the DB is down', async () => {
    const { app } = await buildTestApp({ readiness: () => Promise.reject(new Error('connection refused at 10.0.0.1')) });
    const res = await request(app).get('/ready');
    expectError(res, 503, 'SERVICE_UNAVAILABLE');
    expect(JSON.stringify(res.body)).not.toContain('10.0.0.1');
  });

  it('unknown routes return the error envelope', async () => {
    const { app } = await buildTestApp();
    expectError(await request(app).get('/v1/nope'), 404, 'NOT_FOUND');
    expectError(await request(app).get('/admin'), 404, 'NOT_FOUND');
  });
});

describe('stories', () => {
  const rows = ['a-story', 'b-story', 'c-story', 'd-story', 'e-story'].map((id, i) =>
    storyRow(withId(manifest, id), i < 2 ? '2026-11-30T10:00:00.000001+00:00' : `2026-11-2${i}T10:00:00+00:00`),
  );

  it('paginates with a stable keyset order (publishedAt desc, id asc)', async () => {
    const { app } = await buildTestApp({ rows });
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: request.Response = await request(app).get('/v1/stories').query(cursor ? { limit: 2, cursor } : { limit: 2 });
      expect(res.status).toBe(200);
      expect(storyListSchema.safeParse(res.body.data).success).toBe(true);
      expect(res.headers['cache-control']).toBe('public, max-age=60');
      seen.push(...res.body.data.items.map((s: { id: string }) => s.id));
      cursor = res.body.data.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(seen).toEqual(['a-story', 'b-story', 'e-story', 'd-story', 'c-story']);
    expect(pages).toBe(3);
  });

  it('defaults to 20 and returns summaries only', async () => {
    const { app } = await buildTestApp();
    const res = await request(app).get('/v1/stories');
    expect(res.body.data.items).toHaveLength(1);
    expect(res.body.data.nextCursor).toBeNull();
    expect(res.body.data.items[0].scenes).toBeUndefined();
    expect(res.body.data.items[0].coverAsset.id).toBe('cover');
  });

  it.each([{ limit: 0 }, { limit: 51 }, { limit: 'abc' }, { cursor: 'not!valid' }, { foo: 'bar' }, { limit: ['1', '2'] }])(
    'rejects bad query %o',
    async (q) => {
      const { app } = await buildTestApp();
      expectError(await request(app).get('/v1/stories').query(q), 400, 'BAD_REQUEST');
    },
  );

  it('returns a published manifest with ETag and honours If-None-Match', async () => {
    const { app } = await buildTestApp();
    const res = await request(app).get('/v1/stories/peace-in-the-storm');
    expect(res.status).toBe(200);
    expect(storyManifestSchema.safeParse(res.body.data).success).toBe(true);
    expect(res.headers.etag).toBe('"peace-in-the-storm.v1.s1"');

    const cached = await request(app).get('/v1/stories/peace-in-the-storm').set('If-None-Match', res.headers.etag!);
    expect(cached.status).toBe(304);
    const stale = await request(app).get('/v1/stories/peace-in-the-storm').set('If-None-Match', '"peace-in-the-storm.v0.s1"');
    expect(stale.status).toBe(200);
  });

  it('hides unpublished, invalid and disallowed-asset stories', async () => {
    const broken = withId(manifest, 'broken');
    (broken.scenes[0]!.layers[0] as { x: number }).x = 0.9;
    const offsite = withId(manifest, 'offsite');
    offsite.assets = offsite.assets.map((a) => ({ ...a, url: a.url.replace('http://localhost:3000', 'https://evil.example') }));
    offsite.coverAsset = offsite.assets.find((a) => a.id === 'cover')!;
    const { app } = await buildTestApp({ rows: [storyRow(broken, '2026-11-30T00:00:00Z'), storyRow(offsite, '2026-11-30T00:00:01Z')] });

    expectError(await request(app).get('/v1/stories/peace-in-the-storm'), 404, 'NOT_FOUND'); // draft: not in published set
    expectError(await request(app).get('/v1/stories/broken'), 404, 'NOT_FOUND');
    expectError(await request(app).get('/v1/stories/offsite'), 404, 'NOT_FOUND');
    expect((await request(app).get('/v1/stories')).body.data.items).toEqual([]);
  });

  it('returns 503 (not 500) when the database is unavailable', async () => {
    const { app, repo } = await buildTestApp();
    const down = () => Promise.reject(new Error('connection refused'));
    repo.listPublished = down;
    repo.getPublished = down;
    expectError(await request(app).get('/v1/stories'), 503, 'SERVICE_UNAVAILABLE');
    expectError(await request(app).get('/v1/stories/peace-in-the-storm'), 503, 'SERVICE_UNAVAILABLE');
  });

  it('rejects invalid story ids', async () => {
    const { app } = await buildTestApp();
    expectError(await request(app).get('/v1/stories/Not_A_Slug'), 400, 'BAD_REQUEST');
    expectError(await request(app).get('/v1/stories/%2e%2e'), 400, 'BAD_REQUEST');
  });
});

describe('scripture', () => {
  it('returns 503 when scripture is disabled, while stories still work', async () => {
    const config = testConfig();
    config.bible.enabled = false;
    const { app } = await buildTestApp({ config, provider: null });
    expectError(await request(app).get('/v1/scripture/translations'), 503, 'SCRIPTURE_UNAVAILABLE');
    expectError(await request(app).get('/v1/scripture/passages/MRK.4.35-MRK.4.41'), 503, 'SCRIPTURE_UNAVAILABLE');
    expect((await request(app).get('/v1/stories/peace-in-the-storm')).status).toBe(200);
  });

  it('lists allowlisted translations', async () => {
    const { app } = await buildTestApp({ translations: [FIXTURE_TRANSLATION, { ...FIXTURE_TRANSLATION, code: 'NIV', providerBibleId: 'x', enabled: false }] });
    const res = await request(app).get('/v1/scripture/translations');
    expect(res.status).toBe(200);
    expect(res.body.data.items).toEqual([{ code: 'BSB', name: FIXTURE_TRANSLATION.name, copyright: FIXTURE_TRANSLATION.copyright, audioAvailable: false }]);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('returns a normalized passage, no-store, with no cache expiry by default', async () => {
    const { app } = await buildTestApp();
    const res = await request(app).get('/v1/scripture/passages/MRK.4.35-MRK.4.41');
    expect(res.status).toBe(200);
    expect(scripturePassageSchema.safeParse(res.body.data).success).toBe(true);
    expect(res.body.data.translation).toBe('BSB');
    expect(res.body.data.verses.map((v: { id: string }) => v.id)).toEqual(
      ['MRK.4.35', 'MRK.4.36', 'MRK.4.37', 'MRK.4.38', 'MRK.4.39', 'MRK.4.40', 'MRK.4.41'],
    );
    expect(res.body.data.cacheExpiresAt).toBeNull();
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers.etag).toBeUndefined();
  });

  it('only serves passages referenced by published stories', async () => {
    const { app } = await buildTestApp();
    expect((await request(app).get('/v1/scripture/passages/MRK.4.37')).status).toBe(200); // scene passage
    expectError(await request(app).get('/v1/scripture/passages/JHN.3.16'), 404, 'NOT_FOUND');
    expectError(await request(app).get('/v1/scripture/passages/MRK.4.35-MRK.4.40'), 404, 'NOT_FOUND');
  });

  it.each(['mrk.4.35', 'MRK.4', 'MRK.4.35;DROP', 'MRK.4.41-MRK.4.35'])('rejects malformed passage id %s', async (id) => {
    const { app } = await buildTestApp();
    expectError(await request(app).get(`/v1/scripture/passages/${encodeURIComponent(id)}`), 400, 'BAD_REQUEST');
  });

  it('only accepts allowlisted translation codes', async () => {
    const { app } = await buildTestApp();
    expectError(await request(app).get('/v1/scripture/passages/MRK.4.37?translation=NIV'), 400, 'BAD_REQUEST');
    expectError(await request(app).get('/v1/scripture/passages/MRK.4.37?translation=bsb'), 400, 'BAD_REQUEST');
    expectError(await request(app).get('/v1/scripture/passages/MRK.4.37?translation=BSB&x=1'), 400, 'BAD_REQUEST');
  });

  const failing = (err: Error): ScriptureProvider => ({ fetchPassage: () => Promise.reject(err) });

  it.each<[string, Error, number, string]>([
    ['upstream 500', new UpstreamFailure('s', 'status', 500), 502, 'UPSTREAM_ERROR'],
    ['upstream timeout', new UpstreamFailure('t', 'timeout'), 502, 'UPSTREAM_ERROR'],
    ['upstream 429', new UpstreamFailure('r', 'status', 429, 90), 429, 'RATE_LIMITED'],
    ['upstream 403 licence', new UpstreamFailure('f', 'status', 403), 503, 'SCRIPTURE_UNAVAILABLE'],
    ['unknown error', new Error('boom with secret-key'), 502, 'UPSTREAM_ERROR'],
  ])('maps %s', async (_n, err, status, code) => {
    const { app } = await buildTestApp({ provider: failing(err) });
    const res = await request(app).get('/v1/scripture/passages/MRK.4.37');
    expectError(res, status, code);
    if (status === 429) expect(res.headers['retry-after']).toBe('90');
  });

  it('returns 502 for a malformed provider payload instead of misquoting', async () => {
    const { app } = await buildTestApp({ provider: { fetchPassage: () => Promise.resolve({ data: { id: 'MRK.4.37', content: [] } }) } });
    expectError(await request(app).get('/v1/scripture/passages/MRK.4.37'), 502, 'UPSTREAM_ERROR');
  });

  it('returns 429 QUOTA_EXCEEDED with Retry-After when the budget is spent', async () => {
    const { quotaExceeded } = await import('../../src/lib/errors.js');
    const { app } = await buildTestApp({ provider: failing(quotaExceeded(3600)) });
    const res = await request(app).get('/v1/scripture/passages/MRK.4.37');
    expectError(res, 429, 'QUOTA_EXCEEDED');
    expect(res.headers['retry-after']).toBe('3600');
  });

  it('coalesces concurrent duplicate requests into one upstream call', async () => {
    const inner = new FixtureScriptureProvider();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const provider: ScriptureProvider = { fetchPassage: async (b, p) => (await gate, inner.fetchPassage(b, p)) };
    const { app } = await buildTestApp({ provider });
    const reqs = Array.from({ length: 5 }, () => request(app).get('/v1/scripture/passages/MRK.4.37').then((r) => r));
    await new Promise((r) => setTimeout(r, 50));
    release();
    const results = await Promise.all(reqs);
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(inner.calls).toBe(1);
  });

  describe('approved cache', () => {
    const approved = { ...FIXTURE_TRANSLATION, cacheAllowed: true, maxCacheDays: 7 };
    const config = () => testConfig({ BIBLE_CACHE_ENABLED: 'true', BIBLE_CACHE_TTL_DAYS: '14' });

    it('does not cache when caching is not approved for the translation', async () => {
      const cache = new MemoryScriptureCache();
      const provider = new FixtureScriptureProvider();
      const { app } = await buildTestApp({ config: config(), cache, provider });
      await request(app).get('/v1/scripture/passages/MRK.4.37');
      expect(cache.entries.size).toBe(0);
    });

    it('caches with min(TTL, approved max), serves hits, and never serves expired entries', async () => {
      let now = new Date('2026-11-30T00:00:00Z');
      const cache = new MemoryScriptureCache();
      const provider = new FixtureScriptureProvider();
      const { app } = await buildTestApp({ config: config(), translations: [approved], cache, provider, now: () => now });

      const first = await request(app).get('/v1/scripture/passages/MRK.4.37');
      expect(first.body.data.cacheExpiresAt).toBe('2026-12-07T00:00:00.000Z');
      expect(first.headers['cache-control']).toBe('no-store');
      const hit = await request(app).get('/v1/scripture/passages/MRK.4.37');
      expect(hit.body.data).toEqual(first.body.data);
      expect(provider.calls).toBe(1);

      now = new Date('2026-12-07T00:00:01Z');
      const after = await request(app).get('/v1/scripture/passages/MRK.4.37');
      expect(after.status).toBe(200);
      expect(provider.calls).toBe(2);
    });

    it('does not serve cached text after rights are revoked', async () => {
      const cache = new MemoryScriptureCache();
      const provider = new FixtureScriptureProvider();
      const translations = [{ ...approved }];
      const built = await buildTestApp({ config: config(), translations, cache, provider });
      await request(built.app).get('/v1/scripture/passages/MRK.4.37');
      translations[0]!.cacheAllowed = false; // the memory registry reads records at call time
      const res = await request(built.app).get('/v1/scripture/passages/MRK.4.37');
      expect(res.body.data.cacheExpiresAt).toBeNull();
      expect(provider.calls).toBe(2);
    });

    it('does not serve a stale cache entry when the provider is down', async () => {
      let now = new Date('2026-11-30T00:00:00Z');
      const cache = new MemoryScriptureCache();
      let fail = false;
      const inner = new FixtureScriptureProvider();
      const provider: ScriptureProvider = {
        fetchPassage: (b, p) => (fail ? Promise.reject(new UpstreamFailure('down', 'status', 503)) : inner.fetchPassage(b, p)),
      };
      const { app } = await buildTestApp({ config: config(), translations: [approved], cache, provider, now: () => now });
      await request(app).get('/v1/scripture/passages/MRK.4.37');
      now = new Date('2026-12-08T00:00:00Z');
      fail = true;
      expectError(await request(app).get('/v1/scripture/passages/MRK.4.37'), 502, 'UPSTREAM_ERROR');
    });
  });

  it('audio route is feature-gated (503)', async () => {
    const { app } = await buildTestApp();
    const res = await request(app).get('/v1/scripture/audio/MRK.4');
    expectError(res, 503, 'AUDIO_UNAVAILABLE');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('security', () => {
  it('never leaks credentials in responses or logs', async () => {
    const { log, lines } = captureLogger();
    const config = testConfig({ BIBLE_API_KEY: 'TOP-SECRET-API-KEY' });
    const provider: ScriptureProvider = { fetchPassage: () => Promise.reject(new Error('failed with TOP-SECRET-API-KEY')) };
    const { app } = await buildTestApp({ config, log, provider });
    const res = await request(app).get('/v1/scripture/passages/MRK.4.37?translation=BSB').set('Authorization', 'Bearer abc.def');
    expect(JSON.stringify(res.body)).not.toContain('TOP-SECRET');
    const all = lines.join('\n');
    expect(all).not.toContain('Bearer abc.def');
    expect(all).not.toContain('TOP-SECRET');
    expect(all).not.toContain('translation=BSB'); // no query strings in access logs
    expect(all).toContain('"route":"/v1/scripture/passages/:passageId"');
  });

  it('rate limits public routes with Retry-After', async () => {
    const { app } = await buildTestApp({ globalRateLimit: 2 });
    await request(app).get('/v1/stories');
    await request(app).get('/v1/stories');
    const res = await request(app).get('/v1/stories');
    expectError(res, 429, 'RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('applies tighter scripture limits', async () => {
    const { app } = await buildTestApp({ globalRateLimit: 1000 });
    let last: request.Response | undefined;
    for (let i = 0; i < 31; i++) last = await request(app).get('/v1/scripture/translations');
    expectError(last!, 429, 'RATE_LIMITED');
  });

  it('rejects oversized bodies and does not set CORS headers by default', async () => {
    const { app } = await buildTestApp();
    const res = await request(app).post('/v1/stories').set('Content-Type', 'application/json').set('Origin', 'https://evil.example').send(`{"a":"${'x'.repeat(20_000)}"}`);
    expectError(res, 413, 'PAYLOAD_TOO_LARGE');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
