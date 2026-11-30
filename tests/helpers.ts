import path from 'node:path';
import { createApp } from '../src/app.js';
import { loadFixtureStories } from '../src/bootstrap.js';
import { loadConfig, type Config } from '../src/config/env.js';
import type { StoryManifest } from '../src/contracts/v1.js';
import { createLogger, type Logger } from '../src/lib/logger.js';
import { MemoryScriptureCache, type ScriptureCache } from '../src/modules/scripture/cache.js';
import { FIXTURE_TRANSLATION, FixtureScriptureProvider } from '../src/modules/scripture/fixtures.js';
import { MemoryTranslationRegistry, type TranslationRecord } from '../src/modules/scripture/policy.js';
import type { ScriptureProvider } from '../src/modules/scripture/provider.js';
import { ScriptureService } from '../src/modules/scripture/service.js';
import { MemoryStoryRepository, type PublishedStoryRow } from '../src/modules/stories/repository.js';
import { StoryService } from '../src/modules/stories/service.js';
import type { AccountService } from '../src/modules/accounts/service.js';

export const ORIGIN = 'http://localhost:3000';
export const CONTENT_ROOT = path.resolve('content/stories');

export async function fixtureStory(): Promise<{ manifest: StoryManifest; row: PublishedStoryRow }> {
  const { rows } = await loadFixtureStories(ORIGIN, CONTENT_ROOT);
  const row = rows[0]!;
  return { manifest: structuredClone(row.manifest) as StoryManifest, row };
}

export function testConfig(overrides: Record<string, string> = {}): Config {
  return loadConfig({ NODE_ENV: 'test', DATA_MODE: 'fixtures', LOG_LEVEL: 'silent', ...overrides });
}

export function captureLogger(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  const log = createLogger('debug', false, { write: (s: string) => void lines.push(s) });
  return { log, lines };
}

export interface TestAppOptions {
  rows?: PublishedStoryRow[];
  config?: Config;
  translations?: TranslationRecord[];
  provider?: ScriptureProvider | null;
  cache?: ScriptureCache | null;
  log?: Logger;
  now?: () => Date;
  globalRateLimit?: number;
  readiness?: () => Promise<void>;
  /** Optional parent accounts; omitted = fixtures-mode behaviour (503). */
  accounts?: AccountService;
}

export async function buildTestApp(opts: TestAppOptions = {}) {
  const config = opts.config ?? testConfig();
  const rows = opts.rows ?? [(await fixtureStory()).row];
  const repo = new MemoryStoryRepository(rows);
  const log = opts.log ?? captureLogger().log;
  const provider = opts.provider === undefined ? new FixtureScriptureProvider() : opts.provider;
  const cache = opts.cache === undefined ? new MemoryScriptureCache() : opts.cache;
  const scripture = new ScriptureService({
    config: config.bible,
    registry: new MemoryTranslationRegistry(opts.translations ?? [FIXTURE_TRANSLATION]),
    provider,
    cache,
    stories: repo,
    log,
    now: opts.now,
  });
  const app = createApp({
    config,
    log,
    stories: new StoryService(repo, { allowedOrigins: [ORIGIN], requireHttps: false }, log),
    scripture,
    readiness: opts.readiness ?? (() => Promise.resolve()),
    globalRateLimit: opts.globalRateLimit,
    accounts: opts.accounts,
  });
  return { app, repo, scripture, provider, cache, config };
}

export function storyRow(manifest: StoryManifest, publishedAt: string): PublishedStoryRow {
  return { storyId: manifest.id, contentVersion: manifest.contentVersion, publishedAt, manifest };
}

export function withId(m: StoryManifest, id: string): StoryManifest {
  return { ...structuredClone(m), id };
}
