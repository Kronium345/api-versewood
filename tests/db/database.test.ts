/**
 * Database integration tests against LOCAL Supabase (never a remote project).
 *   npm run db:start && npm run db:reset
 *   set TEST_SUPABASE_URL, TEST_SUPABASE_SERVICE_KEY, TEST_SUPABASE_ANON_KEY from `npx supabase status -o env`
 *   npm run test:integration
 * Skipped (with a message) when those variables are not set.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { beforeAll, describe, expect, it } from 'vitest';
import { manifestPassageIds, type StoryManifest } from '../../src/contracts/v1.js';
import { SupabaseScriptureCache } from '../../src/modules/scripture/cache.js';
import { SupabaseQuotaStore } from '../../src/modules/scripture/quota.js';
import { SupabaseStoryRepository } from '../../src/modules/stories/repository.js';
import { fixtureStory, withId } from '../helpers.js';

const url = process.env.TEST_SUPABASE_URL;
const serviceKey = process.env.TEST_SUPABASE_SERVICE_KEY;
const anonKey = process.env.TEST_SUPABASE_ANON_KEY;
const configured = Boolean(url && serviceKey && anonKey);
if (!configured) console.warn('[db tests] skipped: TEST_SUPABASE_URL / TEST_SUPABASE_SERVICE_KEY / TEST_SUPABASE_ANON_KEY not set');
if (url && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url)) throw new Error('db tests only run against local Supabase');

const opts = { auth: { persistSession: false, autoRefreshToken: false } };
const run = Date.now().toString(36);

describe.skipIf(!configured)('database', () => {
  let svc: SupabaseClient;
  let anon: SupabaseClient;
  let base: StoryManifest;

  beforeAll(async () => {
    svc = createClient(url!, serviceKey!, opts);
    anon = createClient(url!, anonKey!, opts);
    base = (await fixtureStory()).manifest;
  });

  async function insertVersion(m: StoryManifest, status = 'draft') {
    const ok = <T extends { error: unknown }>(r: T) => {
      if (r.error) throw new Error(JSON.stringify(r.error));
      return r;
    };
    ok(await svc.from('stories').upsert({ id: m.id }));
    ok(
      await svc.from('story_versions').insert({
        story_id: m.id, content_version: m.contentVersion, schema_version: 1, status, manifest: m,
        title: m.title, description: m.description, testament: m.testament, themes: m.themes,
      }),
    );
    for (const a of m.assets) {
      ok(
        await svc.from('assets').upsert({
          id: `${m.id}-${a.id}`.slice(0, 64), storage_path: `test/${m.id}/${m.contentVersion}/${a.id}`, kind: a.kind,
          mime: a.mime, bytes: a.bytes, sha256: a.sha256, license_type: 'placeholder-generated', rights_approved: false,
        }),
      );
    }
    const key = { story_id: m.id, content_version: m.contentVersion };
    ok(await svc.from('story_version_assets').insert(m.assets.map((a) => ({ ...key, asset_id: `${m.id}-${a.id}`.slice(0, 64) }))));
    ok(await svc.from('story_version_passages').insert(manifestPassageIds(m).map((p) => ({ ...key, passage_id: p }))));
  }

  const approveAll = (id: string) => svc.from('assets').update({ rights_approved: true }).like('id', `${id}-%`);
  const review = (id: string, v: number) =>
    svc.from('story_versions').update({ status: 'reviewed' }).eq('story_id', id).eq('content_version', v);

  describe('least privilege (anon key)', () => {
    it.each(['stories', 'story_versions', 'assets', 'scripture_translations', 'scripture_cache', 'provider_quota'])(
      'cannot read or write %s',
      async (table) => {
        const read = await anon.from(table).select('*').limit(1);
        expect(read.error ?? (read.data?.length === 0 ? 'empty' : null)).not.toBeNull();
        const write = await anon.from(table).insert({ id: 'x' });
        expect(write.error).not.toBeNull();
      },
    );

    it.each(['list_published_stories', 'get_published_story', 'reserve_provider_quota', 'publish_story_version', 'purge_expired_scripture_cache'])(
      'cannot execute %s',
      async (fn) => {
        const r = await anon.rpc(fn, {});
        expect(r.error).not.toBeNull();
      },
    );

    it('cannot list or upload storage objects', async () => {
      const up = await anon.storage.from('story-assets').upload(`anon-${run}.png`, new Uint8Array([1]), { contentType: 'image/png' });
      expect(up.error).not.toBeNull();
      const drafts = await anon.storage.from('story-drafts').list('stories');
      expect(drafts.data ?? []).toEqual([]);
    });
  });

  describe('publishing', () => {
    it('hides drafts and requires review + approved rights to publish', async () => {
      const m = withId(base, `draft-${run}`);
      await insertVersion(m);
      const repo = new SupabaseStoryRepository(svc);
      expect(await repo.getPublished(m.id)).toBeNull();
      const listed = await repo.listPublished(50, null);
      expect(listed.some((r) => r.storyId === m.id)).toBe(false);

      const draftPublish = await svc.rpc('publish_story_version', { p_story_id: m.id, p_content_version: 1 });
      expect(draftPublish.error?.message).toMatch(/must be reviewed/);

      expect((await review(m.id, 1)).error).toBeNull();
      const unapproved = await svc.rpc('publish_story_version', { p_story_id: m.id, p_content_version: 1 });
      expect(unapproved.error?.message).toMatch(/lack approved/);
      expect(await repo.getPublished(m.id)).toBeNull();

      await approveAll(m.id);
      const ok = await svc.rpc('publish_story_version', { p_story_id: m.id, p_content_version: 1 });
      expect(ok.error).toBeNull();
      const row = await repo.getPublished(m.id);
      expect(row?.contentVersion).toBe(1);
      expect(await repo.isPassagePublished('MRK.4.37')).toBe(true);
      expect(await repo.publishedChapterIds()).toContain('MRK.4');
    });

    it('keeps published snapshots immutable and only deletes drafts', async () => {
      const m = withId(base, `immutable-${run}`);
      await insertVersion(m);
      await review(m.id, 1);
      await approveAll(m.id);
      await svc.rpc('publish_story_version', { p_story_id: m.id, p_content_version: 1 });
      const edit = await svc.from('story_versions').update({ title: 'Changed' }).eq('story_id', m.id);
      expect(edit.error?.message).toMatch(/immutable|check/);
      const del = await svc.from('story_versions').delete().eq('story_id', m.id);
      expect(del.error?.message).toMatch(/only draft/);
    });

    it('rolls back by re-pointing to a retired version', async () => {
      const id = `rollback-${run}`;
      const v1 = withId(base, id);
      const v2 = { ...withId(base, id), contentVersion: 2 };
      await insertVersion(v1);
      await svc.from('story_versions').insert({
        story_id: id, content_version: 2, schema_version: 1, status: 'draft', manifest: v2,
        title: v2.title, description: v2.description, testament: v2.testament, themes: v2.themes,
      });
      await svc.from('story_version_assets').insert(v2.assets.map((a) => ({ story_id: id, content_version: 2, asset_id: `${id}-${a.id}`.slice(0, 64) })));
      await approveAll(id);
      for (const v of [1, 2]) {
        await review(id, v);
        expect((await svc.rpc('publish_story_version', { p_story_id: id, p_content_version: v })).error).toBeNull();
      }
      const repo = new SupabaseStoryRepository(svc);
      expect((await repo.getPublished(id))?.contentVersion).toBe(2);
      expect((await svc.rpc('publish_story_version', { p_story_id: id, p_content_version: 1 })).error).toBeNull();
      expect((await repo.getPublished(id))?.contentVersion).toBe(1);
      await svc.rpc('unpublish_story', { p_story_id: id });
      expect(await repo.getPublished(id)).toBeNull();
    });

    it('rejects manifests whose summary columns disagree', async () => {
      const m = withId(base, `mismatch-${run}`);
      await svc.from('stories').upsert({ id: m.id });
      const r = await svc.from('story_versions').insert({
        story_id: m.id, content_version: 1, schema_version: 1, status: 'draft', manifest: m,
        title: 'Different title', description: m.description, testament: m.testament, themes: m.themes,
      });
      expect(r.error).not.toBeNull();
    });
  });

  describe('quota', () => {
    it('reserves atomically across concurrent callers', async () => {
      const store = new SupabaseQuotaStore(svc);
      const period = `20${String(Math.floor(Math.random() * 80) + 10)}-0${(Date.now() % 9) + 1}-01`;
      await svc.from('provider_quota').delete().eq('period_start', period);
      const results = await Promise.all(Array.from({ length: 20 }, () => store.reserve(period, 10, 1)));
      expect(results.filter((r) => r !== null)).toHaveLength(10);
      const { data } = await svc.from('provider_quota').select('request_count').eq('period_start', period).single();
      expect((data as { request_count: number }).request_count).toBe(10);
    });
  });

  describe('scripture cache rights', () => {
    it('purges cached text immediately when caching rights are revoked, and never returns expired rows', async () => {
      const code = `T${run.slice(-6).toUpperCase()}`.replace(/[^A-Z0-9]/g, 'X').slice(0, 12);
      const ins = await svc.from('scripture_translations').insert({
        code, provider_bible_id: `test-${run}`, name: 'Test', copyright: 'Test', attribution_url: 'https://example.com',
        enabled: true, cache_allowed: true, max_cache_days: 7, policy_verified_at: new Date().toISOString(),
      });
      expect(ins.error).toBeNull();
      const cache = new SupabaseScriptureCache(svc);
      const now = new Date();
      const payload = { reference: 'R', copyright: 'C', verses: [{ id: 'MRK.4.37', text: 'placeholder' }] };
      await cache.put(code, 'MRK.4.37', 1, payload, now, new Date(now.getTime() + 86_400_000));
      await cache.put(code, 'MRK.4.38', 1, payload, new Date(now.getTime() - 2000), new Date(now.getTime() - 1000));
      expect(await cache.get(code, 'MRK.4.37', 1, now)).not.toBeNull();
      expect(await cache.get(code, 'MRK.4.38', 1, now)).toBeNull();

      await svc.from('scripture_translations').update({ cache_allowed: false, max_cache_days: null }).eq('code', code);
      expect(await cache.get(code, 'MRK.4.37', 1, now)).toBeNull();
    });

    it('requires verification before rights can be enabled', async () => {
      const r = await svc.from('scripture_translations').insert({
        code: `U${run.slice(-5).toUpperCase()}`.replace(/[^A-Z0-9]/g, 'X'), provider_bible_id: `unverified-${run}`, name: 'U',
        copyright: 'U', attribution_url: 'https://example.com', enabled: true,
      });
      expect(r.error).not.toBeNull();
    });
  });
});
