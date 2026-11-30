import {
  scripturePassageSchema,
  translationCode,
  type ScripturePassage,
  type Translation,
} from '../../contracts/v1.js';
import {
  AppError,
  UpstreamFailure,
  audioUnavailable,
  badRequest,
  notFound,
  rateLimited,
  scriptureUnavailable,
  upstreamError,
} from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import { isPassageId } from '../../lib/passage-id.js';
import type { StoryRepository } from '../stories/repository.js';
import type { ScriptureCache } from './cache.js';
import { FORMAT_VERSION, NormalizationError, normalizePassage, type NormalizedPassage } from './normalize.js';
import { cacheTtlDays, isServable, toPublicTranslation, type BiblePolicyConfig, type TranslationRecord, type TranslationRegistry } from './policy.js';
import type { ScriptureProvider } from './provider.js';

const DAY_MS = 86_400_000;

export interface ScriptureDeps {
  config: BiblePolicyConfig;
  registry: TranslationRegistry;
  provider: ScriptureProvider | null;
  cache: ScriptureCache | null;
  stories: StoryRepository;
  log: Logger;
  now?: () => Date;
}

export class ScriptureService {
  private readonly inflight = new Map<string, Promise<ScripturePassage>>();
  private readonly now: () => Date;

  constructor(private readonly d: ScriptureDeps) {
    this.now = d.now ?? (() => new Date());
  }

  private ensureEnabled(): ScriptureProvider {
    if (!this.d.config.enabled || !this.d.provider) throw scriptureUnavailable();
    return this.d.provider;
  }

  private async servable(): Promise<TranslationRecord[]> {
    try {
      return (await this.d.registry.list()).filter((t) => isServable(t, this.d.config));
    } catch (err) {
      throw scriptureUnavailable(err);
    }
  }

  async listTranslations(): Promise<Translation[]> {
    this.ensureEnabled();
    return (await this.servable()).map((t) => toPublicTranslation(t, this.d.config));
  }

  async getPassage(passageId: string, translationParam: string | undefined): Promise<ScripturePassage> {
    this.ensureEnabled();
    if (!isPassageId(passageId)) throw badRequest('Invalid passage id.');
    const code = translationParam ?? this.d.config.defaultTranslation;
    if (!translationCode.safeParse(code).success) throw badRequest('Invalid translation.');

    const translation = (await this.servable()).find((t) => t.code === code);
    if (!translation) throw badRequest('Unsupported translation.');

    let allowed: boolean;
    try {
      allowed = await this.d.stories.isPassagePublished(passageId);
    } catch (err) {
      throw scriptureUnavailable(err);
    }
    if (!allowed) throw notFound('Passage not available.');

    // Single-flight: concurrent identical requests share one upstream call.
    const key = `${code}|${passageId}`;
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = this.load(translation, passageId).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async load(t: TranslationRecord, passageId: string): Promise<ScripturePassage> {
    const ttl = cacheTtlDays(t, this.d.config);
    const cache = ttl !== null ? this.d.cache : null;

    if (cache) {
      const hit = await this.safeCacheGet(cache, t, passageId);
      if (hit) return hit;
    }

    const provider = this.ensureEnabled();
    let normalized: NormalizedPassage;
    try {
      const raw = await provider.fetchPassage(t.providerBibleId, passageId);
      normalized = normalizePassage(raw, { passageId, bibleId: t.providerBibleId });
    } catch (err) {
      throw this.mapError(err);
    }

    let cacheExpiresAt: string | null = null;
    if (cache && ttl !== null) {
      // Re-check rights at write time: they may have been revoked during the fetch.
      const current = (await this.servable()).find((x) => x.code === t.code);
      const ttlNow = current ? cacheTtlDays(current, this.d.config) : null;
      if (ttlNow !== null) {
        const fetchedAt = this.now();
        const expiresAt = new Date(fetchedAt.getTime() + ttlNow * DAY_MS);
        try {
          await cache.put(t.code, passageId, FORMAT_VERSION, normalized, fetchedAt, expiresAt);
          cacheExpiresAt = expiresAt.toISOString();
        } catch (err) {
          this.d.log.warn({ err: (err as Error).message }, 'scripture cache write failed');
        }
      }
    }

    return this.build(t, passageId, normalized, cacheExpiresAt);
  }

  private async safeCacheGet(cache: ScriptureCache, t: TranslationRecord, passageId: string): Promise<ScripturePassage | null> {
    try {
      const hit = await cache.get(t.code, passageId, FORMAT_VERSION, this.now());
      if (!hit || hit.expiresAt <= this.now()) return null;
      const p = hit.payload as NormalizedPassage;
      const out = scripturePassageSchema.safeParse({
        translation: t.code,
        passageId,
        reference: p.reference,
        copyright: p.copyright,
        attributionUrl: t.attributionUrl,
        verses: p.verses,
        cacheExpiresAt: hit.expiresAt.toISOString(),
      });
      if (!out.success) {
        await cache.delete(t.code, passageId, FORMAT_VERSION);
        return null;
      }
      return out.data;
    } catch (err) {
      this.d.log.warn({ err: (err as Error).message }, 'scripture cache read failed');
      return null;
    }
  }

  private build(t: TranslationRecord, passageId: string, n: NormalizedPassage, cacheExpiresAt: string | null): ScripturePassage {
    const out = scripturePassageSchema.safeParse({
      translation: t.code,
      passageId,
      reference: n.reference,
      copyright: n.copyright,
      attributionUrl: t.attributionUrl,
      verses: n.verses,
      cacheExpiresAt,
    });
    if (!out.success) throw upstreamError(new NormalizationError('normalized passage violates contract'));
    return out.data;
  }

  private mapError(err: unknown): AppError {
    if (err instanceof AppError) return err;
    if (err instanceof NormalizationError) {
      this.d.log.error({ reason: err.message }, 'scripture normalization failed');
      return upstreamError(err);
    }
    if (err instanceof UpstreamFailure) {
      if (err.kind === 'status' && err.status === 429) return rateLimited(err.retryAfterSeconds ?? 60);
      if (err.kind === 'status' && (err.status === 401 || err.status === 403)) {
        this.d.log.error({ status: err.status }, 'scripture provider rejected credentials or licence');
        return scriptureUnavailable(err);
      }
      return upstreamError(err);
    }
    return upstreamError(err);
  }

  /** Audio is feature-gated and cannot be enabled until formats/rights are verified. */
  getAudio(): never {
    throw audioUnavailable();
  }
}
