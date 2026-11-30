import type { SupabaseClient } from '@supabase/supabase-js';
import type { AccountLibrary, AccountProgress } from '../../contracts/v1.js';
import { RpcError, callRpc } from '../../lib/supabase.js';

/** Raised when an account already holds the maximum number of rows (SQL errcode P0001). */
export class AccountLimitError extends Error {
  override name = 'AccountLimitError';
}

export interface AccountRepository {
  getLibrary(userId: string): Promise<AccountLibrary>;
  /** Returns false when the stored row is newer and was kept. */
  upsertProgress(userId: string, progress: AccountProgress): Promise<boolean>;
  setBookmark(userId: string, storyId: string): Promise<void>;
  deleteBookmark(userId: string, storyId: string): Promise<void>;
  deleteAccountData(userId: string): Promise<void>;
}

const ROW_LIMIT = 500;

/** Writes go through service_role-only SQL functions (supabase/migrations/*_parent_accounts.sql). */
export class SupabaseAccountRepository implements AccountRepository {
  constructor(private readonly db: SupabaseClient) {}

  private async rpc(fn: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      return await callRpc(this.db, fn, args);
    } catch (err) {
      if (err instanceof RpcError && err.message.endsWith(': P0001')) throw new AccountLimitError(fn);
      throw err;
    }
  }

  async getLibrary(userId: string): Promise<AccountLibrary> {
    return (await this.rpc('get_account_library', { p_user_id: userId })) as AccountLibrary;
  }

  async upsertProgress(userId: string, p: AccountProgress): Promise<boolean> {
    const written = await this.rpc('upsert_account_progress', {
      p_user_id: userId,
      p_story_id: p.storyId,
      p_content_version: p.contentVersion,
      p_scene_id: p.sceneId,
      p_completed: p.completed,
      p_updated_at: p.updatedAt,
    });
    return written === true;
  }

  async setBookmark(userId: string, storyId: string): Promise<void> {
    await this.rpc('set_account_bookmark', { p_user_id: userId, p_story_id: storyId });
  }

  async deleteBookmark(userId: string, storyId: string): Promise<void> {
    await this.rpc('delete_account_bookmark', { p_user_id: userId, p_story_id: storyId });
  }

  async deleteAccountData(userId: string): Promise<void> {
    await this.rpc('delete_account_data', { p_user_id: userId });
  }
}

/** In-memory repository for tests. Mirrors the SQL rules (newer wins, clamp, row limit). */
export class MemoryAccountRepository implements AccountRepository {
  readonly progress = new Map<string, Map<string, AccountProgress>>();
  readonly bookmarks = new Map<string, Map<string, string>>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  getLibrary(userId: string): Promise<AccountLibrary> {
    const progress = [...(this.progress.get(userId)?.values() ?? [])].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const bookmarks = [...(this.bookmarks.get(userId)?.entries() ?? [])]
      .map(([storyId, createdAt]) => ({ storyId, createdAt }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return Promise.resolve({ progress, bookmarks });
  }

  upsertProgress(userId: string, p: AccountProgress): Promise<boolean> {
    let rows = this.progress.get(userId);
    if (!rows) this.progress.set(userId, (rows = new Map<string, AccountProgress>()));
    const at = new Date(Math.min(Date.parse(p.updatedAt), this.now().getTime())).toISOString();
    const existing = rows.get(p.storyId);
    if (!existing && rows.size >= ROW_LIMIT) return Promise.reject(new AccountLimitError('upsert_account_progress'));
    if (existing && Date.parse(existing.updatedAt) >= Date.parse(at)) return Promise.resolve(false);
    rows.set(p.storyId, { ...p, updatedAt: at });
    return Promise.resolve(true);
  }

  setBookmark(userId: string, storyId: string): Promise<void> {
    let rows = this.bookmarks.get(userId);
    if (!rows) this.bookmarks.set(userId, (rows = new Map<string, string>()));
    if (rows.has(storyId)) return Promise.resolve();
    if (rows.size >= ROW_LIMIT) return Promise.reject(new AccountLimitError('set_account_bookmark'));
    rows.set(storyId, this.now().toISOString());
    return Promise.resolve();
  }

  deleteBookmark(userId: string, storyId: string): Promise<void> {
    this.bookmarks.get(userId)?.delete(storyId);
    return Promise.resolve();
  }

  deleteAccountData(userId: string): Promise<void> {
    this.progress.delete(userId);
    this.bookmarks.delete(userId);
    return Promise.resolve();
  }
}
