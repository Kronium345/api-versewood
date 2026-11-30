import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env.js';
import { ContentError, isSafeLottie, loadStorySource, sniffMime } from '../../src/modules/stories/content-source.js';
import { assetUrlAllowed, decodeCursor, encodeCursor } from '../../src/modules/stories/service.js';
import { solidPng } from '../../scripts/generate-fixture-assets.js';

const live = {
  NODE_ENV: 'production',
  DATA_MODE: 'live',
  SUPABASE_URL: 'https://proj.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_abc',
  PUBLIC_ASSET_ORIGIN: 'https://proj.supabase.co',
};

describe('config', () => {
  it('accepts a valid production config with scripture disabled when no key is set', () => {
    const c = loadConfig(live);
    expect(c.bible.enabled).toBe(false);
    expect(c.bible.cacheEnabled).toBe(false);
    expect(c.supabase?.url).toBe('https://proj.supabase.co');
  });

  it.each<[string, Record<string, string>, RegExp]>([
    ['fixtures in production', { ...live, DATA_MODE: 'fixtures' }, /fixtures is not allowed/],
    ['missing data mode in production', { ...live, DATA_MODE: '' }, /DATA_MODE/],
    ['live without supabase', { NODE_ENV: 'development', DATA_MODE: 'live' }, /requires SUPABASE_URL/],
    ['publishable key as server key', { ...live, SUPABASE_SERVICE_ROLE_KEY: 'sb_publishable_x' }, /secret key/],
    ['non-approved provider origin', { ...live, BIBLE_API_BASE_URL: 'https://evil.example/v1' }, /rest\.api\.bible/],
    ['audio enabled before verification', { ...live, BIBLE_AUDIO_ENABLED: 'true' }, /not supported yet/],
    ['http supabase in production', { ...live, SUPABASE_URL: 'http://proj.supabase.co' }, /https/],
    ['http asset origin in production', { ...live, PUBLIC_ASSET_ORIGIN: 'http://cdn.example' }, /https/],
    ['asset origin with path', { ...live, PUBLIC_ASSET_ORIGIN: 'https://cdn.example/path' }, /bare origin/],
    ['bad boolean', { ...live, BIBLE_CACHE_ENABLED: 'yes' }, /BIBLE_CACHE_ENABLED/],
  ])('rejects %s', (_n, env, pattern) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(pattern);
  });

  it('defaults to fixtures mode in development with an empty environment', () => {
    expect(loadConfig({}).dataMode).toBe('fixtures');
  });

  it('never includes secret values in config errors', () => {
    try {
      loadConfig({ ...live, SUPABASE_SERVICE_ROLE_KEY: 'sb_publishable_TOPSECRET' });
    } catch (e) {
      expect(String(e)).not.toContain('TOPSECRET');
    }
  });
});

describe('asset validation', () => {
  it('sniffs MIME from bytes, not names', () => {
    expect(sniffMime('image', solidPng(1, 1, [0, 0, 0, 255]))).toBe('image/png');
    expect(sniffMime('image', Buffer.from('<svg onload=alert(1)>'))).toBeNull();
    expect(sniffMime('image', Buffer.from('<html>'))).toBeNull();
    expect(sniffMime('audio', Buffer.from('ID3\x04\x00'))).toBe('audio/mpeg');
    expect(sniffMime('audio', Buffer.from('OggS\x00'))).toBe('audio/ogg');
    expect(sniffMime('rive', Buffer.from('RIVE\x07'))).toBe('application/octet-stream');
    expect(sniffMime('rive', Buffer.from('MZ\x90'))).toBeNull();
  });

  it('rejects lottie with expressions or external assets', () => {
    const ok = { v: '5.7.0', fr: 30, ip: 0, op: 60, w: 100, h: 100, layers: [{ ks: { o: { a: 0, k: 100 } } }] };
    expect(isSafeLottie(Buffer.from(JSON.stringify(ok)))).toBe(true);
    const expr = { ...ok, layers: [{ ks: { o: { a: 0, k: 100, x: 'var $bm_rt = eval("1")' } } }] };
    expect(isSafeLottie(Buffer.from(JSON.stringify(expr)))).toBe(false);
    const ext = { ...ok, assets: [{ id: 'i', u: 'https://evil.example/', p: 'x.png' }] };
    expect(isSafeLottie(Buffer.from(JSON.stringify(ext)))).toBe(false);
    expect(isSafeLottie(Buffer.from('not json'))).toBe(false);
  });

  it('enforces asset URL origin and https policy', () => {
    const policy = { allowedOrigins: ['https://cdn.example'], requireHttps: true };
    expect(assetUrlAllowed('https://cdn.example/stories/a/1/x.png', policy)).toBe(true);
    expect(assetUrlAllowed('https://evil.example/x.png', policy)).toBe(false);
    expect(assetUrlAllowed('http://cdn.example/x.png', policy)).toBe(false);
    expect(assetUrlAllowed('https://cdn.example/x.png?token=abc', policy)).toBe(false);
    expect(assetUrlAllowed('https://user:pw@cdn.example/x.png', policy)).toBe(false);
  });

  it('rejects story sources whose files escape the directory or lack rights', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vw-content-'));
    await mkdir(path.join(dir, 'assets'));
    await writeFile(path.join(dir, 'assets/c.png'), solidPng(2, 2, [1, 2, 3, 255]));
    const story = (file: string) => ({ id: 'x', contentVersion: 1, coverAsset: 'c', assets: [{ id: 'c', kind: 'image', file }] });
    await writeFile(path.join(dir, 'story.json'), JSON.stringify(story('../secret.png')));
    await expect(loadStorySource(dir, () => 'http://localhost/x.png')).rejects.toThrow(ContentError);
    await writeFile(path.join(dir, 'story.json'), JSON.stringify(story('assets/c.png')));
    await expect(loadStorySource(dir, () => 'http://localhost/x.png')).rejects.toThrow(/manifest is invalid/);
  });
});

describe('cursor', () => {
  it('round-trips and rejects tampering', () => {
    const c = encodeCursor({ publishedAt: '2026-11-30T00:00:00.123456+00:00', storyId: 'peace-in-the-storm' });
    expect(decodeCursor(c)).toEqual({ publishedAt: '2026-11-30T00:00:00.123456+00:00', storyId: 'peace-in-the-storm' });
    for (const bad of ['!!!', Buffer.from('{"p":"x","i":"a"}').toString('base64url'), Buffer.from('[]').toString('base64url'), 'a'.repeat(300)]) {
      expect(() => decodeCursor(bad)).toThrow(/Invalid cursor/);
    }
  });
});
