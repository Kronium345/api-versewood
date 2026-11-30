import type { SupabaseClient } from '@supabase/supabase-js';
import { callRpc } from '../../lib/supabase.js';

export interface PublishedStoryRow {
  storyId: string;
  contentVersion: number;
  /** Kept as the database string to preserve microsecond precision for keyset cursors. */
  publishedAt: string;
  manifest: unknown;
}

export interface StoryKey {
  publishedAt: string;
  storyId: string;
}

export interface StoryRepository {
  listPublished(limit: number, after: StoryKey | null): Promise<PublishedStoryRow[]>;
  getPublished(storyId: string): Promise<PublishedStoryRow | null>;
  isPassagePublished(passageId: string): Promise<boolean>;
  publishedChapterIds(): Promise<string[]>;
  ping(): Promise<void>;
}

interface RpcRow {
  story_id: string;
  content_version: number;
  published_at: string;
  manifest: unknown;
}

const toRow = (r: RpcRow): PublishedStoryRow => ({
  storyId: r.story_id,
  contentVersion: r.content_version,
  publishedAt: r.published_at,
  manifest: r.manifest,
});

export class RepositoryError extends Error {
  override name = 'RepositoryError';
}

/** Reads go through service_role-only SQL functions that enforce the published pointer. */
export class SupabaseStoryRepository implements StoryRepository {
  constructor(private readonly db: SupabaseClient) {}

  async listPublished(limit: number, after: StoryKey | null): Promise<PublishedStoryRow[]> {
    const data = await callRpc(this.db, 'list_published_stories', {
      p_limit: limit,
      p_after_published_at: after?.publishedAt ?? null,
      p_after_id: after?.storyId ?? null,
    });
    return (data as RpcRow[]).map(toRow);
  }

  async getPublished(storyId: string): Promise<PublishedStoryRow | null> {
    const data = await callRpc(this.db, 'get_published_story', { p_story_id: storyId });
    const rows = data as RpcRow[];
    return rows[0] ? toRow(rows[0]) : null;
  }

  async isPassagePublished(passageId: string): Promise<boolean> {
    const data = await callRpc(this.db, 'is_passage_published', { p_passage_id: passageId });
    return data === true;
  }

  async publishedChapterIds(): Promise<string[]> {
    const data = await callRpc(this.db, 'published_chapter_ids');
    return data as string[];
  }

  async ping(): Promise<void> {
    const { error } = await this.db.from('stories').select('id').limit(1);
    if (error) throw new RepositoryError(`ping failed: ${error.code || 'unknown'}`);
  }
}

/** In-memory repository for fixtures mode and tests. Mirrors the SQL ordering semantics. */
export class MemoryStoryRepository implements StoryRepository {
  constructor(private rows: PublishedStoryRow[] = []) {}

  set(rows: PublishedStoryRow[]): void {
    this.rows = rows;
  }

  private sorted(): PublishedStoryRow[] {
    return [...this.rows].sort((a, b) =>
      a.publishedAt === b.publishedAt
        ? a.storyId < b.storyId
          ? -1
          : 1
        : a.publishedAt < b.publishedAt
          ? 1
          : -1,
    );
  }

  listPublished(limit: number, after: StoryKey | null): Promise<PublishedStoryRow[]> {
    const rows = this.sorted().filter(
      (r) =>
        !after ||
        r.publishedAt < after.publishedAt ||
        (r.publishedAt === after.publishedAt && r.storyId > after.storyId),
    );
    return Promise.resolve(rows.slice(0, limit));
  }

  getPublished(storyId: string): Promise<PublishedStoryRow | null> {
    return Promise.resolve(this.rows.find((r) => r.storyId === storyId) ?? null);
  }

  isPassagePublished(passageId: string): Promise<boolean> {
    return Promise.resolve(this.rows.some((r) => collectPassages(r.manifest).includes(passageId)));
  }

  publishedChapterIds(): Promise<string[]> {
    const chapters = new Set<string>();
    for (const r of this.rows) {
      for (const p of collectPassages(r.manifest)) {
        const [start, end] = p.split('-');
        const [book, c1] = (start ?? '').split('.');
        const c2 = (end ?? start ?? '').split('.')[1];
        for (let c = Number(c1); c <= Number(c2); c++) chapters.add(`${book}.${c}`);
      }
    }
    return Promise.resolve([...chapters]);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }
}

function collectPassages(manifest: unknown): string[] {
  const m = manifest as { passageIds?: string[]; scenes?: { passageIds?: string[] }[]; memoryVerseId?: string };
  return [
    ...(m.passageIds ?? []),
    ...(m.scenes ?? []).flatMap((s) => s.passageIds ?? []),
    ...(m.memoryVerseId ? [m.memoryVerseId] : []),
  ];
}
