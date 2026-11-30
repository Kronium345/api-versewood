/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return -- raw SQL rows */
/**
 * Runs the real migration in PGlite (in-process WASM Postgres; Supabase itself runs 17) with stubs for Supabase's
 * roles and storage schema, then exercises grants, RLS, publishing rules, immutability,
 * rollback, keyset pagination, quota and cache-rights triggers. No Docker needed.
 */
import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { loadFixtureStories } from '../../src/bootstrap.js';

it('migration behaves as specified on Postgres (PGlite)', { timeout: 60_000 }, async () => {
const dir = 'supabase/migrations';
const migrations = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort().map((f) => readFileSync(`${dir}/${f}`, 'utf8'));
const { rows } = await loadFixtureStories('https://proj.supabase.co', 'content/stories');
const m = rows[0]!.manifest as Record<string, any>;

const db = new PGlite();
const failures: string[] = [];
const ok = (name: string, cond: boolean, extra = '') => void (cond || failures.push(`${name}${extra ? ' — ' + extra : ''}`));
const expectErr = async (name: string, q: string, params: unknown[], re: RegExp) => {
  try { await db.query<any>(q, params); ok(name, false, 'no error'); }
  catch (e) { ok(name, re.test((e as Error).message), (e as Error).message); }
};

await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema storage;
  create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
`);
for (const sql of migrations) await db.exec(sql);

// grants
for (const t of ['stories', 'story_versions', 'assets', 'scripture_translations', 'scripture_cache', 'provider_quota']) {
  const r = await db.query<any>(`select has_table_privilege('anon', 'public.${t}', 'select') a, has_table_privilege('authenticated', 'public.${t}', 'insert') b, has_table_privilege('service_role', 'public.${t}', 'select') c`);
  ok(`grants on ${t}`, !r.rows[0].a && !r.rows[0].b && r.rows[0].c);
}
for (const f of ['reserve_provider_quota(date,integer,integer)', 'publish_story_version(text,integer)', 'list_published_stories(integer,timestamptz,text)']) {
  const r = await db.query<any>(`select has_function_privilege('anon', 'public.${f}', 'execute') a, has_function_privilege('service_role', 'public.${f}', 'execute') s`);
  ok(`execute ${f}`, !r.rows[0].a && r.rows[0].s);
}
const rls = await db.query<any>(`select count(*)::int n from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and not c.relrowsecurity`);
ok('RLS enabled on all tables', rls.rows[0].n === 0);
const buckets = await db.query<any>(`select id, public from storage.buckets order by id`);
ok('buckets', JSON.stringify(buckets.rows) === JSON.stringify([{ id: 'story-assets', public: true }, { id: 'story-drafts', public: false }]));

// story lifecycle
const insertVersion = async (id: string, v: number, manifest: Record<string, any>) => {
  await db.query<any>(`insert into stories(id) values ($1) on conflict do nothing`, [id]);
  await db.query<any>(`insert into story_versions(story_id, content_version, schema_version, manifest, title, description, testament, themes)
    values ($1,$2,1,$3,$4,$5,$6,$7)`, [id, v, manifest, manifest.title, manifest.description, manifest.testament, manifest.themes]);
};
await insertVersion(m.id, 1, m);
for (const a of m.assets) {
  await db.query<any>(`insert into assets(id, storage_path, kind, mime, bytes, sha256, license_type) values ($1,$2,$3,$4,$5,$6,'placeholder-generated')`,
    [a.id, `stories/${m.id}/1/${a.sha256}.png`, a.kind, a.mime, a.bytes, a.sha256]);
  await db.query<any>(`insert into story_version_assets values ($1, 1, $2)`, [m.id, a.id]);
}
for (const p of ['MRK.4.35-MRK.4.41', 'MRK.4.35-MRK.4.36', 'MRK.4.37', 'MRK.4.38', 'MRK.4.39-MRK.4.41']) {
  await db.query<any>(`insert into story_version_passages values ($1, 1, $2)`, [m.id, p]);
}
await expectErr('mismatched summary rejected', `insert into story_versions(story_id, content_version, schema_version, manifest, title, description, testament) values ($1, 9, 1, $2, 'Other', $3, 'new')`, [m.id, m, m.description], /manifest_consistent/);
await expectErr('bad passage id rejected', `insert into story_version_passages values ($1, 1, 'MRK 4:35')`, [m.id], /check/);
await expectErr('publish draft refused', `select publish_story_version($1, 1)`, [m.id], /must be reviewed/);
ok('draft not listed', (await db.query<any>(`select * from list_published_stories(20)`)).rows.length === 0);
ok('draft passage not allowed', (await db.query<any>(`select is_passage_published('MRK.4.37') v`)).rows[0].v === false);
await db.query<any>(`update story_versions set status='reviewed' where story_id=$1`, [m.id]);
await expectErr('reviewed snapshot immutable', `update story_versions set title='X' where story_id=$1`, [m.id], /immutable/);
await expectErr('unapproved assets refused', `select publish_story_version($1, 1)`, [m.id], /lack approved/);
await db.query<any>(`update assets set rights_approved = true`);
await expectErr('asset identity immutable', `update assets set sha256 = repeat('a', 64) where id = 'cover'`, [], /immutable/);
const pub = await db.query<any>(`select publish_story_version($1, 1) at`, [m.id]);
ok('publish reviewed + approved', pub.rows[0].at !== null);
const got = await db.query<any>(`select * from get_published_story($1)`, [m.id]);
ok('get_published_story', got.rows.length === 1 && got.rows[0].manifest.id === m.id);
ok('passage allowlisted', (await db.query<any>(`select is_passage_published('MRK.4.37') v`)).rows[0].v === true);
ok('other passage not allowlisted', (await db.query<any>(`select is_passage_published('JHN.3.16') v`)).rows[0].v === false);
ok('chapter ids', JSON.stringify((await db.query<any>(`select published_chapter_ids() c`)).rows.map((r) => r.c)) === '["MRK.4"]');
await expectErr('published version cannot be deleted', `delete from story_versions where story_id=$1`, [m.id], /only draft/);

// v2 + rollback
const m2 = { ...m, contentVersion: 2 };
await insertVersion(m.id, 2, m2);
await db.query<any>(`insert into story_version_assets select story_id, 2, asset_id from story_version_assets where content_version = 1`);
await db.query<any>(`update story_versions set status='reviewed' where story_id=$1 and content_version=2`, [m.id]);
await db.query<any>(`select publish_story_version($1, 2)`, [m.id]);
const st = await db.query<any>(`select content_version, status from story_versions where story_id=$1 order by 1`, [m.id]);
ok('v2 published, v1 retired', JSON.stringify(st.rows) === '[{"content_version":1,"status":"retired"},{"content_version":2,"status":"published"}]');
await db.query<any>(`select publish_story_version($1, 1)`, [m.id]);
ok('rollback to v1', (await db.query<any>(`select content_version from get_published_story($1)`, [m.id])).rows[0].content_version === 1);
await expectErr('invalid transition retired->draft', `update story_versions set status='draft' where story_id=$1 and content_version=2`, [m.id], /transition/);

// keyset pagination with ties
for (const [id, at] of <[string, string][]>[['a-story', '2026-11-30T10:00:00.000001Z'], ['b-story', '2026-11-30T10:00:00.000001Z'], ['c-story', '2026-11-29T10:00:00Z']]) {
  const mm = { ...m, id };
  await insertVersion(id, 1, mm);
  await db.query<any>(`update story_versions set status='reviewed' where story_id=$1`, [id]);
  await db.query<any>(`select publish_story_version($1, 1)`, [id]);
  await db.query<any>(`alter table story_versions disable trigger story_versions_guard`);
  await db.query<any>(`update story_versions set published_at=$2 where story_id=$1`, [id, at]);
  await db.query<any>(`alter table story_versions enable trigger story_versions_guard`);
}
const all: string[] = [];
let after: (string | null)[] = [null, null];
for (let i = 0; i < 5; i++) {
  const page = await db.query<any>(`select story_id, published_at::text p from list_published_stories(2, $1::timestamptz, $2)`, after);
  if (!page.rows.length) break;
  all.push(...page.rows.map((r) => r.story_id));
  const last = page.rows.at(-1);
  after = [last.p, last.story_id];
}
ok('keyset pagination order', JSON.stringify(all) === JSON.stringify(['peace-in-the-storm', 'a-story', 'b-story', 'c-story']), all.join(','));
ok('keyset complete + unique', new Set(all).size === 4 && all.indexOf('a-story') < all.indexOf('b-story') && all.at(-1) === 'c-story', all.join(','));

await db.query<any>(`select unpublish_story('c-story')`);
ok('unpublish', (await db.query<any>(`select * from get_published_story('c-story')`)).rows.length === 0);

// quota
const res: (number | null)[] = [];
for (let i = 0; i < 12; i++) res.push((await db.query<any>(`select reserve_provider_quota('2026-11-01', 10) n`)).rows[0].n);
ok('quota caps at budget', res.filter((n) => n !== null).length === 10 && res.at(-1) === null, res.join(','));
ok('quota multi-count', (await db.query<any>(`select reserve_provider_quota('2026-12-01', 10, 4) n`)).rows[0].n === 4);

// translations / cache rights
await expectErr('enable without verification refused', `insert into scripture_translations(code, provider_bible_id, name, copyright, attribution_url, enabled) values ('BSB','x','n','c','https://e.com', true)`, [], /rights_require_verification/);
await expectErr('cache without max days refused', `insert into scripture_translations(code, provider_bible_id, name, copyright, attribution_url, enabled, cache_allowed, policy_verified_at) values ('BSB','x','n','c','https://e.com', true, true, now())`, [], /cache_requires_max_days/);
await db.query<any>(`insert into scripture_translations(code, provider_bible_id, name, copyright, attribution_url, enabled, cache_allowed, max_cache_days, policy_verified_at) values ('BSB','x','n','c','https://e.com', true, true, 14, now())`);
await db.query<any>(`insert into scripture_cache values ('BSB','MRK.4.37',1,'{}', now() - interval '20 days', now() - interval '6 days'), ('BSB','MRK.4.38',1,'{}', now(), now() + interval '14 days')`);
ok('purge expired', (await db.query<any>(`select purge_expired_scripture_cache() n`)).rows[0].n === 1);
await db.query<any>(`update scripture_translations set max_cache_days = 7 where code='BSB'`);
ok('shorter max days purges longer entries', (await db.query<any>(`select count(*)::int n from scripture_cache`)).rows[0].n === 0);
await db.query<any>(`insert into scripture_cache values ('BSB','MRK.4.38',1,'{}', now(), now() + interval '7 days')`);
await db.query<any>(`update scripture_translations set cache_allowed = false, max_cache_days = null where code='BSB'`);
ok('revocation purges cache', (await db.query<any>(`select count(*)::int n from scripture_cache`)).rows[0].n === 0);

expect(failures).toEqual([]);
});
