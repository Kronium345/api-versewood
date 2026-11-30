import type { SupabaseClient } from '@supabase/supabase-js';
import type { NormalizedPassage } from './normalize.js';

export interface CachedPassage {
  payload: unknown;
  expiresAt: Date;
}

/**
 * Rights-gated passage cache. Callers must check policy before both reads and writes.
 * Expired entries are never returned (no stale fallback on outage).
 */
export interface ScriptureCache {
  get(translation: string, passageId: string, formatVersion: number, now: Date): Promise<CachedPassage | null>;
  put(translation: string, passageId: string, formatVersion: number, payload: NormalizedPassage, fetchedAt: Date, expiresAt: Date): Promise<void>;
  delete(translation: string, passageId: string, formatVersion: number): Promise<void>;
}

export class SupabaseScriptureCache implements ScriptureCache {
  constructor(private readonly db: SupabaseClient) {}

  async get(translation: string, passageId: string, formatVersion: number, now: Date): Promise<CachedPassage | null> {
    const { data, error } = await this.db
      .from('scripture_cache')
      .select('payload, expires_at')
      .eq('translation_code', translation)
      .eq('passage_id', passageId)
      .eq('format_version', formatVersion)
      .gt('expires_at', now.toISOString())
      .maybeSingle();
    if (error) throw new Error(`scripture_cache read failed: ${error.code || 'unknown'}`);
    if (!data) return null;
    const row: { payload: unknown; expires_at: string } = data;
    return { payload: row.payload, expiresAt: new Date(row.expires_at) };
  }

  async put(translation: string, passageId: string, formatVersion: number, payload: NormalizedPassage, fetchedAt: Date, expiresAt: Date): Promise<void> {
    const { error } = await this.db.from('scripture_cache').upsert({
      translation_code: translation,
      passage_id: passageId,
      format_version: formatVersion,
      payload,
      fetched_at: fetchedAt.toISOString(),
      expires_at: expiresAt.toISOString(),
    });
    if (error) throw new Error(`scripture_cache write failed: ${error.code || 'unknown'}`);
  }

  async delete(translation: string, passageId: string, formatVersion: number): Promise<void> {
    const { error } = await this.db
      .from('scripture_cache')
      .delete()
      .eq('translation_code', translation)
      .eq('passage_id', passageId)
      .eq('format_version', formatVersion);
    if (error) throw new Error(`scripture_cache delete failed: ${error.code || 'unknown'}`);
  }
}

export class MemoryScriptureCache implements ScriptureCache {
  readonly entries = new Map<string, { payload: unknown; expiresAt: Date }>();
  private key = (t: string, p: string, f: number) => `${t}|${p}|${f}`;

  get(t: string, p: string, f: number, now: Date): Promise<CachedPassage | null> {
    const e = this.entries.get(this.key(t, p, f));
    return Promise.resolve(e && e.expiresAt > now ? { ...e } : null);
  }
  put(t: string, p: string, f: number, payload: NormalizedPassage, _fetchedAt: Date, expiresAt: Date): Promise<void> {
    this.entries.set(this.key(t, p, f), { payload: structuredClone(payload), expiresAt });
    return Promise.resolve();
  }
  delete(t: string, p: string, f: number): Promise<void> {
    this.entries.delete(this.key(t, p, f));
    return Promise.resolve();
  }
}
