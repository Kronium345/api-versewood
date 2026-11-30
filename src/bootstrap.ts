import { SupabaseAuthGateway } from './modules/accounts/auth.js';
import { SupabaseAccountRepository } from './modules/accounts/repository.js';
import { AccountService } from './modules/accounts/service.js';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppDependencies, FixtureAsset } from './app.js';
import type { Config } from './config/env.js';
import type { Logger } from './lib/logger.js';
import { createServerSupabase } from './lib/supabase.js';
import { MemoryScriptureCache, SupabaseScriptureCache } from './modules/scripture/cache.js';
import { FIXTURE_TRANSLATION, FixtureScriptureProvider } from './modules/scripture/fixtures.js';
import { CachedTranslationRegistry, MemoryTranslationRegistry, SupabaseTranslationRegistry } from './modules/scripture/policy.js';
import { ApiBibleClient } from './modules/scripture/provider.js';
import { QuotaGuard, SupabaseQuotaStore } from './modules/scripture/quota.js';
import { ScriptureService } from './modules/scripture/service.js';
import { loadStorySource } from './modules/stories/content-source.js';
import { MemoryStoryRepository, SupabaseStoryRepository, type PublishedStoryRow } from './modules/stories/repository.js';
import { StoryService } from './modules/stories/service.js';

export const CONTENT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'content', 'stories');

/** Loads every content/stories/<id>/<version>/story.json as an in-memory "published" story. */
export async function loadFixtureStories(assetOrigin: string, root = CONTENT_ROOT) {
  const rows: PublishedStoryRow[] = [];
  const assets = new Map<string, FixtureAsset>();
  const storyDirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  let i = 0;
  for (const s of storyDirs.filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const versions = (await readdir(path.join(root, s.name), { withFileTypes: true })).filter((d) => d.isDirectory());
    // Highest version wins, mirroring the published pointer.
    const latest = versions.map((v) => v.name).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))[0];
    if (!latest) continue;
    const built = await loadStorySource(path.join(root, s.name, latest), ({ storyId, contentVersion, sha256, ext }) =>
      `${assetOrigin}/fixtures/assets/stories/${storyId}/${contentVersion}/${sha256}.${ext}`,
    );
    for (const a of built.assets) assets.set(a.objectPath, { mime: a.mime, data: a.data });
    rows.push({
      storyId: built.manifest.id,
      contentVersion: built.manifest.contentVersion,
      publishedAt: new Date(Date.UTC(2026, 10, 30, 0, 0, i++)).toISOString(),
      manifest: built.manifest,
    });
  }
  return { rows, assets };
}

export async function buildDependencies(config: Config, log: Logger): Promise<AppDependencies> {
  const prod = config.nodeEnv === 'production';

  if (config.dataMode === 'fixtures') {
    const origin = config.publicAssetOrigins[0] ?? `http://localhost:${config.port}`;
    const { rows, assets } = await loadFixtureStories(origin);
    const repo = new MemoryStoryRepository(rows);
    log.warn({ stories: rows.length }, 'FIXTURES MODE: local placeholder content, not for production');
    return {
      config,
      log,
      stories: new StoryService(repo, { allowedOrigins: [origin], requireHttps: false }, log),
      scripture: new ScriptureService({
        config: config.bible,
        registry: new MemoryTranslationRegistry([FIXTURE_TRANSLATION]),
        provider: new FixtureScriptureProvider(),
        cache: new MemoryScriptureCache(),
        stories: repo,
        log,
      }),
      readiness: () => Promise.resolve(),
      fixtureAssets: assets,
    };
  }

  const sb = config.supabase!;
  const db = createServerSupabase(sb.url, sb.serviceKey);
  const repo = new SupabaseStoryRepository(db);
  const quota = new QuotaGuard(new SupabaseQuotaStore(db), config.bible.monthlyBudget);
  const provider = config.bible.apiKey
    ? new ApiBibleClient({ baseUrl: config.bible.baseUrl, apiKey: config.bible.apiKey }, quota, log)
    : null;
  if (!provider) log.warn('BIBLE_API_KEY not set: Scripture routes return 503; stories still work');

  return {
    config,
    log,
    stories: new StoryService(repo, { allowedOrigins: config.publicAssetOrigins, requireHttps: prod }, log),
    scripture: new ScriptureService({
      config: config.bible,
      registry: new CachedTranslationRegistry(new SupabaseTranslationRegistry(db), 30_000),
      provider,
      cache: new SupabaseScriptureCache(db),
      stories: repo,
      log,
    }),
    accounts: new AccountService(new SupabaseAccountRepository(db), new SupabaseAuthGateway(db), log),
    readiness: () => repo.ping(),
  };
}
