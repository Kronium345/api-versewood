import type { SupabaseClient } from '@supabase/supabase-js';
import { quotaExceeded, serviceUnavailable } from '../../lib/errors.js';
import { callRpc } from '../../lib/supabase.js';

/**
 * Upstream call budget. Conservative assumption until the account's billing period is
 * verified: calendar months in UTC. Every upstream attempt (metadata, passages, audio,
 * retries — successful or not) reserves one call *before* it is made.
 */
export function periodStart(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

export function secondsUntilNextPeriod(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000));
}

export interface QuotaStore {
  /** Atomically add `count`; returns the new total, or null if it would exceed `limit`. */
  reserve(period: string, limit: number, count: number): Promise<number | null>;
}

export class QuotaGuard {
  constructor(
    private readonly store: QuotaStore,
    private readonly monthlyBudget: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async reserve(count = 1): Promise<void> {
    const now = this.now();
    let result: number | null;
    try {
      result = await this.store.reserve(periodStart(now), this.monthlyBudget, count);
    } catch (err) {
      // Fail closed: without a reservation we must not call the provider.
      throw serviceUnavailable(err);
    }
    if (result === null) throw quotaExceeded(secondsUntilNextPeriod(now));
  }
}

export class SupabaseQuotaStore implements QuotaStore {
  constructor(private readonly db: SupabaseClient) {}
  async reserve(period: string, limit: number, count: number): Promise<number | null> {
    const data = await callRpc(this.db, 'reserve_provider_quota', {
      p_period_start: period,
      p_limit: limit,
      p_count: count,
    });
    return typeof data === 'number' ? data : null;
  }
}

export class MemoryQuotaStore implements QuotaStore {
  readonly counts = new Map<string, number>();
  reserve(period: string, limit: number, count: number): Promise<number | null> {
    const current = this.counts.get(period) ?? 0;
    if (current + count > limit) return Promise.resolve(null);
    this.counts.set(period, current + count);
    return Promise.resolve(current + count);
  }
}
