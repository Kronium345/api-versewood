/**
 * Reviewed publishing workflow (server/admin only; there are no public admin endpoints).
 *
 *   npm run content -- stage <dir>                         validate, register assets (unapproved), upload to private
 *                                                         story-drafts, verify hashes, save draft version
 *   npm run content -- approve-assets <story> <ver> --by <name>   record rights approval for the version's assets
 *   npm run content -- review <story> <ver> --by <name>  draft -> reviewed (editorial + theological sign-off)
 *   npm run content -- publish <story> <ver> [--smoke <apiBaseUrl>]
 *                                                         promote assets to public immutable paths, then
 *                                                         transactionally publish + move pointer, then smoke read
 *   npm run content -- rollback <story> <ver>            re-point to a previously published (retired) version
 *   npm run content -- unpublish <story>
 *   npm run content -- status <story>
 *
 * Requires SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and PUBLIC_ASSET_ORIGIN in the environment.
 * Failures leave the previous published pointer untouched.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { manifestPassageIds } from '../src/contracts/v1.js';
import { callRpc, createServerSupabase, publicAssetUrl } from '../src/lib/supabase.js';
import { loadStorySource, sha256Hex } from '../src/modules/stories/content-source.js';

const DRAFTS = 'story-drafts';
const PUBLIC = 'story-assets';

class CliError extends Error {}

/** Registry ids are namespaced per story version; manifest asset ids are only unique per manifest. */
export const registryId = (storyId: string, version: number, assetId: string) => `${storyId}.v${version}.${assetId}`;

function env(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new CliError(`${name} is required`);
  return v;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function assetOrigin(): string {
  const o = new URL(env('PUBLIC_ASSET_ORIGIN'));
  const local = ['localhost', '127.0.0.1'].includes(o.hostname);
  if (o.protocol !== 'https:' && !local) throw new CliError('PUBLIC_ASSET_ORIGIN must be https (except localhost)');
  return o.origin;
}

function check<T>(res: { data: T; error: { message?: string; code?: string } | null }, what: string): T {
  if (res.error) throw new CliError(`${what} failed: ${res.error.code ?? ''} ${res.error.message ?? ''}`.trim());
  return res.data;
}

async function downloadSha(db: SupabaseClient, bucket: string, objectPath: string): Promise<string | null> {
  const { data, error } = await db.storage.from(bucket).download(objectPath);
  if (error || !data) return null;
  return sha256Hex(Buffer.from(await data.arrayBuffer()));
}

async function stage(db: SupabaseClient, dir: string): Promise<void> {
  const origin = assetOrigin();
  const built = await loadStorySource(dir, ({ storyId, contentVersion, sha256, ext }) =>
    publicAssetUrl(origin, `stories/${storyId}/${contentVersion}/${sha256}.${ext}`),
  );
  const m = built.manifest;
  console.log(`validated ${m.id} v${m.contentVersion}: ${built.assets.length} assets, ${m.scenes.length} scenes`);

  const existing = check<{ status: string } | null>(
    await db.from('story_versions').select('status').eq('story_id', m.id).eq('content_version', m.contentVersion).maybeSingle(),
    'read version',
  );
  if (existing && existing.status !== 'draft') throw new CliError(`v${m.contentVersion} is ${existing.status}; create a new contentVersion instead`);

  for (const a of built.assets) {
    const rid = registryId(m.id, m.contentVersion, a.id);
    const row = check<{ storage_path: string; sha256: string; bytes: number; mime: string; kind: string } | null>(await db.from('assets').select('storage_path, sha256, bytes, mime, kind').eq('id', rid).maybeSingle(), 'read asset');
    if (row) {
      if (row.sha256 !== a.sha256 || Number(row.bytes) !== a.bytes || row.mime !== a.mime || row.kind !== a.kind) {
        throw new CliError(`asset ${rid} already registered with different content; registered assets are immutable`);
      }
    } else {
      const r = built.rights[a.id]!;
      check(
        await db.from('assets').insert({
          id: rid,
          storage_path: a.objectPath,
          kind: a.kind,
          mime: a.mime,
          bytes: a.bytes,
          sha256: a.sha256,
          license_type: r.licenseType,
          source_url: r.sourceUrl,
          creator: r.creator,
          attribution: r.attribution,
          rights_expires_at: r.expiresAt ?? null,
          rights_approved: false,
        }),
        `register asset ${a.id}`,
      );
    }

    const staged = await downloadSha(db, DRAFTS, a.objectPath);
    if (staged !== a.sha256) {
      if (staged) throw new CliError(`staged object ${a.objectPath} has unexpected content`);
      check(await db.storage.from(DRAFTS).upload(a.objectPath, a.data, { contentType: a.mime, upsert: false }), `upload ${a.id}`);
      if ((await downloadSha(db, DRAFTS, a.objectPath)) !== a.sha256) throw new CliError(`hash verification failed for ${a.id}`);
    }
  }
  console.log('assets staged in private story-drafts and verified');

  check(await db.from('stories').upsert({ id: m.id }, { onConflict: 'id', ignoreDuplicates: true }), 'upsert story');
  const versionRow = {
    story_id: m.id,
    content_version: m.contentVersion,
    schema_version: m.schemaVersion,
    status: 'draft',
    manifest: m,
    title: m.title,
    description: m.description,
    testament: m.testament,
    themes: m.themes,
  };
  check(await db.from('story_versions').upsert(versionRow), 'save draft version');
  const key = { story_id: m.id, content_version: m.contentVersion };
  check(await db.from('story_version_assets').delete().match(key), 'reset asset links');
  check(await db.from('story_version_assets').insert(built.assets.map((a) => ({ ...key, asset_id: registryId(m.id, m.contentVersion, a.id) }))), 'link assets');
  check(await db.from('story_version_passages').delete().match(key), 'reset passage links');
  check(await db.from('story_version_passages').insert(manifestPassageIds(m).map((p) => ({ ...key, passage_id: p }))), 'link passages');
  console.log(`saved draft ${m.id} v${m.contentVersion}. Next: approve-assets, review, publish.`);
}

async function versionAssets(db: SupabaseClient, story: string, version: number) {
  const links = check(
    await db.from('story_version_assets').select('asset_id').eq('story_id', story).eq('content_version', version),
    'read asset links',
  ) as { asset_id: string }[];
  if (!links.length) throw new CliError(`no assets linked to ${story} v${version}`);
  return check(
    await db.from('assets').select('id, storage_path, sha256, mime, license_type, rights_approved').in('id', links.map((l) => l.asset_id)),
    'read assets',
  ) as { id: string; storage_path: string; sha256: string; mime: string; license_type: string; rights_approved: boolean }[];
}

async function approveAssets(db: SupabaseClient, story: string, version: number, by: string, allowPlaceholder: boolean) {
  const assets = await versionAssets(db, story, version);
  const placeholders = assets.filter((a) => a.license_type.startsWith('placeholder'));
  if (placeholders.length && !allowPlaceholder) {
    throw new CliError(`${placeholders.length} placeholder asset(s) cannot be rights-approved (local testing: --allow-placeholder)`);
  }
  const ids = assets.filter((a) => !a.rights_approved).map((a) => a.id);
  if (ids.length) {
    check(
      await db.from('assets').update({ rights_approved: true, rights_approved_by: by, rights_approved_at: new Date().toISOString() }).in('id', ids),
      'approve assets',
    );
  }
  console.log(`rights approved for ${ids.length} asset(s) by ${by}`);
}

async function review(db: SupabaseClient, story: string, version: number, by: string) {
  const res = check(
    await db
      .from('story_versions')
      .update({ status: 'reviewed', reviewed_by: by, reviewed_at: new Date().toISOString() })
      .eq('story_id', story)
      .eq('content_version', version)
      .eq('status', 'draft')
      .select('status'),
    'mark reviewed',
  ) as unknown[];
  if (!res.length) throw new CliError(`${story} v${version} is not a draft`);
  console.log(`${story} v${version} marked reviewed by ${by}`);
}

async function publish(db: SupabaseClient, story: string, version: number, smoke?: string) {
  const assets = await versionAssets(db, story, version);
  const unapproved = assets.filter((a) => !a.rights_approved);
  // Public objects are discoverable and cannot be reliably retracted: approve before upload.
  if (unapproved.length) throw new CliError(`rights not approved: ${unapproved.map((a) => a.id).join(', ')}`);

  for (const a of assets) {
    const live = await downloadSha(db, PUBLIC, a.storage_path);
    if (live === a.sha256) continue;
    if (live) throw new CliError(`public object ${a.storage_path} exists with different content`);
    const { data, error } = await db.storage.from(DRAFTS).download(a.storage_path);
    if (error || !data) throw new CliError(`staged object missing for ${a.id}; re-run stage`);
    const bytes = Buffer.from(await data.arrayBuffer());
    if (sha256Hex(bytes) !== a.sha256) throw new CliError(`staged object hash mismatch for ${a.id}`);
    check(
      await db.storage.from(PUBLIC).upload(a.storage_path, bytes, { contentType: a.mime, cacheControl: '31536000', upsert: false }),
      `promote ${a.id}`,
    );
    if ((await downloadSha(db, PUBLIC, a.storage_path)) !== a.sha256) throw new CliError(`public hash verification failed for ${a.id}`);
  }
  console.log(`${assets.length} asset(s) present at immutable public paths`);

  const at = await callRpc(db, 'publish_story_version', { p_story_id: story, p_content_version: version });
  console.log(`published ${story} v${version} at ${String(at)}`);
  if (smoke) await smokeRead(smoke, story, version);
}

async function smokeRead(apiBase: string, story: string, version: number) {
  const res = await fetch(new URL(`/v1/stories/${story}`, apiBase), { signal: AbortSignal.timeout(10_000) });
  const body = (await res.json()) as { data?: { contentVersion?: number } };
  if (res.status !== 200 || body.data?.contentVersion !== version) {
    throw new CliError(`smoke read failed: status ${res.status}, contentVersion ${body.data?.contentVersion}`);
  }
  console.log(`smoke read OK: ${apiBase} serves ${story} v${version}`);
}

async function status(db: SupabaseClient, story: string) {
  const s = check(await db.from('stories').select('id, published_version').eq('id', story).maybeSingle(), 'read story');
  const v = check(
    await db.from('story_versions').select('content_version, status, published_at, reviewed_by').eq('story_id', story).order('content_version'),
    'read versions',
  );
  console.log(JSON.stringify({ story: s, versions: v }, null, 2));
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const db = createServerSupabase(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), 30_000);
  const story = args[0] ?? '';
  const version = Number(args[1]);
  const needVersion = () => {
    if (!story || !Number.isInteger(version) || version < 1) throw new CliError('usage: <storyId> <contentVersion>');
  };
  const by = () => {
    const b = flag(args, '--by');
    if (!b) throw new CliError('--by <reviewer name> is required');
    return b;
  };
  switch (cmd) {
    case 'stage':
      if (!args[0]) throw new CliError('usage: stage <dir>');
      return stage(db, args[0]);
    case 'approve-assets':
      needVersion();
      return approveAssets(db, story, version, by(), args.includes('--allow-placeholder'));
    case 'review':
      needVersion();
      return review(db, story, version, by());
    case 'publish':
      needVersion();
      return publish(db, story, version, flag(args, '--smoke'));
    case 'rollback':
      needVersion();
      await callRpc(db, 'publish_story_version', { p_story_id: story, p_content_version: version });
      console.log(`rolled back ${story} to v${version}`);
      return;
    case 'unpublish':
      if (!story) throw new CliError('usage: unpublish <storyId>');
      await callRpc(db, 'unpublish_story', { p_story_id: story });
      console.log(`unpublished ${story}`);
      return;
    case 'status':
      return status(db, story);
    default:
      throw new CliError('commands: stage | approve-assets | review | publish | rollback | unpublish | status');
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : 'failed');
  process.exit(1);
});
