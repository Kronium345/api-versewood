import type { SupabaseClient } from '@supabase/supabase-js';
import type { Config } from '../../config/env.js';
import type { Translation } from '../../contracts/v1.js';

/** Explicit, owner-approved rights configuration for one translation (never inferred). */
export interface TranslationRecord {
  code: string;
  providerBibleId: string;
  providerAudioBibleId: string | null;
  name: string;
  copyright: string;
  attributionUrl: string;
  enabled: boolean;
  cacheAllowed: boolean;
  maxCacheDays: number | null;
  audioAllowed: boolean;
  audioDownloadAllowed: boolean;
  commercialAllowed: boolean;
  policyVerifiedAt: string | null;
}

export interface TranslationRegistry {
  list(): Promise<TranslationRecord[]>;
}

export type BiblePolicyConfig = Config['bible'];

/** Whether a translation may be served at all under the current configuration. */
export function isServable(t: TranslationRecord, cfg: BiblePolicyConfig): boolean {
  if (!t.enabled || !t.policyVerifiedAt) return false;
  if (!/^https:\/\//.test(t.attributionUrl) || !t.copyright.trim()) return false;
  // Operating commercially requires each translation to be cleared for commercial use.
  if (cfg.commercialApproved && !t.commercialAllowed) return false;
  const expected = cfg.expectedBibleIds[t.code];
  if (expected?.text && expected.text !== t.providerBibleId) return false;
  return true;
}

/** Cache TTL in days if caching this translation is permitted, else null. */
export function cacheTtlDays(t: TranslationRecord, cfg: BiblePolicyConfig): number | null {
  if (!cfg.cacheEnabled || !isServable(t, cfg) || !t.cacheAllowed || t.maxCacheDays === null) return null;
  const days = Math.min(cfg.cacheTtlDays, t.maxCacheDays);
  return days >= 1 ? days : null;
}

export function audioAvailable(t: TranslationRecord, cfg: BiblePolicyConfig): boolean {
  if (!cfg.audioEnabled || !isServable(t, cfg) || !t.audioAllowed || !t.providerAudioBibleId) return false;
  const expected = cfg.expectedBibleIds[t.code];
  return !(expected?.audio && expected.audio !== t.providerAudioBibleId);
}

export function toPublicTranslation(t: TranslationRecord, cfg: BiblePolicyConfig): Translation {
  return { code: t.code, name: t.name, copyright: t.copyright, audioAvailable: audioAvailable(t, cfg) };
}

interface TranslationRow {
  code: string;
  provider_bible_id: string;
  provider_audio_bible_id: string | null;
  name: string;
  copyright: string;
  attribution_url: string;
  enabled: boolean;
  cache_allowed: boolean;
  max_cache_days: number | null;
  audio_allowed: boolean;
  audio_download_allowed: boolean;
  commercial_allowed: boolean;
  policy_verified_at: string | null;
}

export class SupabaseTranslationRegistry implements TranslationRegistry {
  constructor(private readonly db: SupabaseClient) {}

  async list(): Promise<TranslationRecord[]> {
    const { data, error } = await this.db
      .from('scripture_translations')
      .select(
        'code, provider_bible_id, provider_audio_bible_id, name, copyright, attribution_url, enabled, cache_allowed, max_cache_days, audio_allowed, audio_download_allowed, commercial_allowed, policy_verified_at',
      )
      .order('code');
    if (error) throw new Error(`scripture_translations read failed: ${error.code || 'unknown'}`);
    return (data as TranslationRow[]).map((r) => ({
      code: r.code,
      providerBibleId: r.provider_bible_id,
      providerAudioBibleId: r.provider_audio_bible_id,
      name: r.name,
      copyright: r.copyright,
      attributionUrl: r.attribution_url,
      enabled: r.enabled,
      cacheAllowed: r.cache_allowed,
      maxCacheDays: r.max_cache_days,
      audioAllowed: r.audio_allowed,
      audioDownloadAllowed: r.audio_download_allowed,
      commercialAllowed: r.commercial_allowed,
      policyVerifiedAt: r.policy_verified_at,
    }));
  }
}

export class MemoryTranslationRegistry implements TranslationRegistry {
  constructor(public records: TranslationRecord[]) {}
  list(): Promise<TranslationRecord[]> {
    return Promise.resolve(this.records.map((r) => ({ ...r })));
  }
}

/** Short-lived in-process cache of the registry so each request doesn't hit the DB. */
export class CachedTranslationRegistry implements TranslationRegistry {
  private value: { at: number; records: TranslationRecord[] } | null = null;
  constructor(
    private readonly inner: TranslationRegistry,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}
  async list(): Promise<TranslationRecord[]> {
    if (this.value && this.now() - this.value.at < this.ttlMs) return this.value.records;
    const records = await this.inner.list();
    this.value = { at: this.now(), records };
    return records;
  }
  invalidate(): void {
    this.value = null;
  }
}
