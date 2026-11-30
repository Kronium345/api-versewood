import { AppError, UpstreamFailure, scriptureUnavailable } from '../../lib/errors.js';
import { boundedGet, parseRetryAfter } from '../../lib/http.js';
import type { Logger } from '../../lib/logger.js';
import { parsePassageId } from '../../lib/passage-id.js';
import type { QuotaGuard } from './quota.js';

export interface ScriptureProvider {
  /** Raw provider JSON for a passage. Throws UpstreamFailure or AppError. */
  fetchPassage(bibleId: string, passageId: string): Promise<unknown>;
}

export interface ApiBibleOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxAttempts?: number;
  backoffMs?: number;
  breakerThreshold?: number;
  breakerCooldownMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const BIBLE_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

/**
 * API.Bible REST client. Fixed origin (config-validated), fixed paths, api-key header
 * server-side only. Each attempt reserves quota first; only transient GET failures are
 * retried, a bounded number of times; a simple circuit breaker sheds load during outages.
 */
export class ApiBibleClient implements ScriptureProvider {
  private failures = 0;
  private openUntil = 0;
  private readonly o: Required<Omit<ApiBibleOptions, 'fetchImpl'>> & { fetchImpl?: typeof fetch };

  constructor(
    opts: ApiBibleOptions,
    private readonly quota: QuotaGuard,
    private readonly log: Logger,
  ) {
    this.o = {
      timeoutMs: 8000,
      maxBytes: 2 * 1024 * 1024,
      maxAttempts: 2,
      backoffMs: 300,
      breakerThreshold: 5,
      breakerCooldownMs: 30_000,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      now: Date.now,
      ...opts,
    };
  }

  async fetchPassage(bibleId: string, passageId: string): Promise<unknown> {
    if (!BIBLE_ID_RE.test(bibleId) || !parsePassageId(passageId)) {
      throw new UpstreamFailure('refusing invalid provider path', 'invalid');
    }
    return this.get(['bibles', bibleId, 'passages', passageId], {
      'content-type': 'json',
      'include-notes': 'false',
      'include-titles': 'false',
      'include-chapter-numbers': 'false',
      'include-verse-numbers': 'true',
      'include-verse-spans': 'false',
    });
  }

  /** Used by the discovery script; same guards as passage fetches. */
  async listBibles(query: Record<string, string>): Promise<unknown> {
    return this.get(['bibles'], query);
  }

  private buildUrl(segments: string[], query: Record<string, string>): URL {
    const base = new URL(this.o.baseUrl);
    const url = new URL(`${base.href.replace(/\/+$/, '')}/${segments.map(encodeURIComponent).join('/')}`);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    if (url.origin !== base.origin) throw new UpstreamFailure('provider origin mismatch', 'invalid');
    return url;
  }

  private async get(segments: string[], query: Record<string, string>): Promise<unknown> {
    if (this.o.now() < this.openUntil) throw scriptureUnavailable();
    const url = this.buildUrl(segments, query);

    let lastError: unknown;
    for (let attempt = 1; attempt <= this.o.maxAttempts; attempt++) {
      await this.quota.reserve(1); // throws 429/503 AppError; counted even if the call fails
      try {
        const res = await boundedGet(url, {
          headers: { 'api-key': this.o.apiKey, accept: 'application/json' },
          timeoutMs: this.o.timeoutMs,
          maxBytes: this.o.maxBytes,
          fetchImpl: this.o.fetchImpl,
        });
        if (res.status === 200) {
          let body: unknown;
          try {
            body = JSON.parse(res.body);
          } catch {
            throw new UpstreamFailure('invalid JSON from provider', 'invalid', 200);
          }
          this.failures = 0;
          return body;
        }
        const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
        throw new UpstreamFailure(`provider status ${res.status}`, 'status', res.status, retryAfter);
      } catch (err) {
        if (err instanceof AppError) throw err;
        lastError = err;
        const f = err instanceof UpstreamFailure ? err : new UpstreamFailure('unknown', 'network');
        this.log.warn({ attempt, kind: f.kind, status: f.status }, 'scripture provider call failed');
        if (!f.transient || attempt === this.o.maxAttempts) break;
        await this.o.sleep(this.o.backoffMs * attempt);
      }
    }

    const f = lastError instanceof UpstreamFailure ? lastError : new UpstreamFailure('unknown', 'network');
    if (f.transient) {
      this.failures++;
      if (this.failures >= this.o.breakerThreshold) {
        this.openUntil = this.o.now() + this.o.breakerCooldownMs;
        this.failures = 0;
        this.log.error({ cooldownMs: this.o.breakerCooldownMs }, 'scripture provider circuit opened');
      }
    }
    throw f;
  }
}
