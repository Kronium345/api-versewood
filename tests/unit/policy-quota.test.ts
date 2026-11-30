import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/lib/errors.js';
import { FIXTURE_TRANSLATION } from '../../src/modules/scripture/fixtures.js';
import { audioAvailable, cacheTtlDays, isServable, type TranslationRecord } from '../../src/modules/scripture/policy.js';
import { MemoryQuotaStore, QuotaGuard, periodStart, secondsUntilNextPeriod } from '../../src/modules/scripture/quota.js';
import { testConfig } from '../helpers.js';

const t = (o: Partial<TranslationRecord> = {}): TranslationRecord => ({ ...FIXTURE_TRANSLATION, ...o });

describe('translation policy', () => {
  const cfg = testConfig().bible;
  const cacheCfg = testConfig({ BIBLE_CACHE_ENABLED: 'true', BIBLE_CACHE_TTL_DAYS: '14' }).bible;

  it('requires explicit enablement and verification', () => {
    expect(isServable(t(), cfg)).toBe(true);
    expect(isServable(t({ enabled: false }), cfg)).toBe(false);
    expect(isServable(t({ policyVerifiedAt: null }), cfg)).toBe(false);
    expect(isServable(t({ attributionUrl: 'http://insecure' }), cfg)).toBe(false);
  });

  it('commercial operation requires commercial rights per translation', () => {
    const commercial = testConfig({ BIBLE_COMMERCIAL_APPROVED: 'true' }).bible;
    expect(isServable(t({ commercialAllowed: false }), commercial)).toBe(false);
    expect(isServable(t({ commercialAllowed: true }), commercial)).toBe(true);
  });

  it('disables a translation whose provider id differs from the configured id', () => {
    const pinned = testConfig({ BIBLE_BSB_ID: 'expected-id' }).bible;
    expect(isServable(t({ providerBibleId: 'something-else' }), pinned)).toBe(false);
    expect(isServable(t({ providerBibleId: 'expected-id' }), pinned)).toBe(true);
  });

  it('cache is off by default and uses the minimum approved TTL', () => {
    expect(cacheTtlDays(t({ cacheAllowed: true, maxCacheDays: 30 }), cfg)).toBeNull();
    expect(cacheTtlDays(t({ cacheAllowed: false, maxCacheDays: 30 }), cacheCfg)).toBeNull();
    expect(cacheTtlDays(t({ cacheAllowed: true, maxCacheDays: null }), cacheCfg)).toBeNull();
    expect(cacheTtlDays(t({ cacheAllowed: true, maxCacheDays: 30 }), cacheCfg)).toBe(14);
    expect(cacheTtlDays(t({ cacheAllowed: true, maxCacheDays: 7 }), cacheCfg)).toBe(7);
  });

  it('audio is never available while the feature flag is off', () => {
    expect(audioAvailable(t({ audioAllowed: true, providerAudioBibleId: 'a' }), cfg)).toBe(false);
  });
});

describe('quota', () => {
  it('uses UTC calendar months', () => {
    expect(periodStart(new Date('2026-11-30T23:59:59Z'))).toBe('2026-11-01');
    expect(periodStart(new Date('2026-12-01T00:00:00Z'))).toBe('2026-12-01');
    expect(secondsUntilNextPeriod(new Date('2026-11-30T23:59:00Z'))).toBe(60);
  });

  it('reserves until the budget is exhausted, then returns 429 with Retry-After', async () => {
    const store = new MemoryQuotaStore();
    const guard = new QuotaGuard(store, 3, () => new Date('2026-11-30T23:00:00Z'));
    await guard.reserve();
    await guard.reserve(2);
    const err = await guard.reserve().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).status).toBe(429);
    expect((err as AppError).options.retryAfterSeconds).toBe(3600);
    expect(store.counts.get('2026-11-01')).toBe(3);
  });

  it('concurrent reservations never exceed the budget', async () => {
    const store = new MemoryQuotaStore();
    const guard = new QuotaGuard(store, 10);
    const results = await Promise.allSettled(Array.from({ length: 25 }, () => guard.reserve()));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
  });

  it('fails closed (503) when the quota store is unavailable', async () => {
    const guard = new QuotaGuard({ reserve: () => Promise.reject(new Error('db down')) }, 10);
    await expect(guard.reserve()).rejects.toMatchObject({ status: 503 });
  });
});
