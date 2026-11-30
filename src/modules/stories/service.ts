import { z } from 'zod';
import { storyManifestSchema, storySlug, summaryOf, type StoryManifest, type StorySummary } from '../../contracts/v1.js';
import { badRequest, notFound, serviceUnavailable } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { PublishedStoryRow, StoryKey, StoryRepository } from './repository.js';

const cursorSchema = z.strictObject({
  p: z
    .string()
    .min(1)
    .max(40)
    .refine((s) => !Number.isNaN(Date.parse(s))),
  i: storySlug,
});

export function encodeCursor(key: StoryKey): string {
  return Buffer.from(JSON.stringify({ p: key.publishedAt, i: key.storyId })).toString('base64url');
}

export function decodeCursor(cursor: string): StoryKey {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) throw badRequest('Invalid cursor.');
  try {
    const parsed = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return { publishedAt: parsed.p, storyId: parsed.i };
  } catch {
    throw badRequest('Invalid cursor.');
  }
}

export interface AssetUrlPolicy {
  allowedOrigins: string[];
  requireHttps: boolean;
}

export function assetUrlAllowed(url: string, policy: AssetUrlPolicy): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (policy.requireHttps && u.protocol !== 'https:') return false;
  return policy.allowedOrigins.length === 0 || policy.allowedOrigins.includes(u.origin);
}

/** Storage failures are availability problems (503), never generic 500s. */
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw serviceUnavailable(err);
  }
}

export interface StoryDetail {
  manifest: StoryManifest;
  etag: string;
}

export class StoryService {
  constructor(
    private readonly repo: StoryRepository,
    private readonly policy: AssetUrlPolicy,
    private readonly log: Logger,
  ) {}

  /** Defence in depth: a published snapshot must still satisfy the contract and asset policy. */
  private validate(row: PublishedStoryRow): StoryManifest | null {
    const parsed = storyManifestSchema.safeParse(row.manifest);
    if (!parsed.success) {
      this.log.error({ storyId: row.storyId, contentVersion: row.contentVersion }, 'published manifest failed validation');
      return null;
    }
    const m = parsed.data;
    if (m.id !== row.storyId || m.contentVersion !== row.contentVersion) {
      this.log.error({ storyId: row.storyId }, 'published manifest identity mismatch');
      return null;
    }
    if (!m.assets.every((a) => assetUrlAllowed(a.url, this.policy))) {
      this.log.error({ storyId: row.storyId }, 'published manifest has disallowed asset url');
      return null;
    }
    return m;
  }

  async list(limit: number, cursor: string | undefined): Promise<{ items: StorySummary[]; nextCursor: string | null }> {
    const after = cursor ? decodeCursor(cursor) : null;
    const rows = await guarded(() => this.repo.listPublished(limit + 1, after));
    const page = rows.slice(0, limit);
    const items: StorySummary[] = [];
    for (const row of page) {
      const m = this.validate(row);
      if (m) items.push(summaryOf(m));
    }
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > limit && last ? encodeCursor({ publishedAt: last.publishedAt, storyId: last.storyId }) : null;
    return { items, nextCursor };
  }

  async get(storyId: string): Promise<StoryDetail> {
    if (!storySlug.safeParse(storyId).success) throw badRequest('Invalid story id.');
    const row = await guarded(() => this.repo.getPublished(storyId));
    if (!row) throw notFound('Story not found.');
    const m = this.validate(row);
    if (!m) throw notFound('Story not found.');
    // Published snapshots are immutable, so (id, contentVersion) identifies the bytes.
    return { manifest: m, etag: `"${m.id}.v${m.contentVersion}.s${m.schemaVersion}"` };
  }
}
