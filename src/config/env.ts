import { z } from 'zod';

const bool = z
  .enum(['true', 'false', ''])
  .default('false')
  .transform((v) => v === 'true');

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

// Fixed provider origin: the base URL is configuration, never user input, and must be the
// approved API.Bible origin.
const APPROVED_BIBLE_ORIGIN = 'https://rest.api.bible';

const rawSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // Optional in development/test (defaults to fixtures); production must set DATA_MODE=live.
  DATA_MODE: z.enum(['fixtures', 'live']).optional(),
  SUPABASE_URL: optionalString,
  SUPABASE_SERVICE_ROLE_KEY: optionalString,
  BIBLE_API_KEY: optionalString,
  BIBLE_API_BASE_URL: z.string().default('https://rest.api.bible/v1'),
  BIBLE_DEFAULT_TRANSLATION: z.string().regex(/^[A-Z0-9]{2,12}$/).default('BSB'),
  BIBLE_BSB_ID: optionalString,
  BIBLE_BSB_AUDIO_ID: optionalString,
  BIBLE_CACHE_ENABLED: bool,
  BIBLE_CACHE_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  BIBLE_MONTHLY_REQUEST_BUDGET: z.coerce.number().int().min(0).max(10_000_000).default(5000),
  BIBLE_AUDIO_ENABLED: bool,
  BIBLE_AUDIO_DOWNLOAD_ALLOWED: bool,
  BIBLE_COMMERCIAL_APPROVED: bool,
  PUBLIC_ASSET_ORIGIN: optionalString,
  CORS_ALLOWED_ORIGINS: optionalString,
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
});

export interface Config {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  logLevel: string;
  dataMode: 'fixtures' | 'live';
  supabase: { url: string; serviceKey: string } | null;
  bible: {
    enabled: boolean;
    apiKey: string | null;
    baseUrl: string;
    defaultTranslation: string;
    cacheEnabled: boolean;
    cacheTtlDays: number;
    monthlyBudget: number;
    audioEnabled: boolean;
    audioDownloadAllowed: boolean;
    commercialApproved: boolean;
    /** Provider ids from env, cross-checked against the DB registry (mismatch => disabled). */
    expectedBibleIds: Record<string, { text?: string; audio?: string }>;
  };
  publicAssetOrigins: string[];
  corsOrigins: string[];
  trustProxyHops: number;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

function origin(value: string, name: string): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a valid URL`);
  }
  if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) {
    throw new ConfigError(`${name} must be a bare origin (scheme://host[:port])`);
  }
  return u.origin;
}

/** Parse and validate configuration. Throws ConfigError (fail closed) on invalid input. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = rawSchema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new ConfigError(`Invalid configuration: ${fields} (see .env.example)`);
  }
  const prod = parsed.data.NODE_ENV === 'production';
  if (prod && !parsed.data.DATA_MODE) throw new ConfigError('DATA_MODE=live must be set explicitly in production');
  const e = { ...parsed.data, DATA_MODE: parsed.data.DATA_MODE ?? 'fixtures' };

  if (prod && e.DATA_MODE === 'fixtures') {
    throw new ConfigError('DATA_MODE=fixtures is not allowed in production');
  }

  let supabase: Config['supabase'] = null;
  if (e.DATA_MODE === 'live') {
    if (!e.SUPABASE_URL || !e.SUPABASE_SERVICE_ROLE_KEY) {
      throw new ConfigError('DATA_MODE=live requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
    }
    const url = new URL(e.SUPABASE_URL);
    if (prod && url.protocol !== 'https:') throw new ConfigError('SUPABASE_URL must use https in production');
    if (e.SUPABASE_SERVICE_ROLE_KEY.startsWith('sb_publishable_')) {
      throw new ConfigError('SUPABASE_SERVICE_ROLE_KEY must be a server secret key, not a publishable key');
    }
    supabase = { url: url.origin, serviceKey: e.SUPABASE_SERVICE_ROLE_KEY };
  }

  const baseUrl = e.BIBLE_API_BASE_URL.replace(/\/+$/, '');
  if (new URL(baseUrl).origin !== APPROVED_BIBLE_ORIGIN) {
    throw new ConfigError(`BIBLE_API_BASE_URL must be on ${APPROVED_BIBLE_ORIGIN}`);
  }

  // Scripture is enabled in live mode only when a key is configured; fixtures mode always
  // serves placeholder (non-Scripture) text through the same pipeline.
  const bibleEnabled = e.DATA_MODE === 'fixtures' || Boolean(e.BIBLE_API_KEY);

  if (e.BIBLE_AUDIO_ENABLED) {
    // Fail closed: API.Bible documents neither the unit of `expiresAt` nor the format of
    // timecode `start`/`end`. Audio normalization must be verified against a real,
    // rights-approved account response before this can be turned on.
    throw new ConfigError(
      'BIBLE_AUDIO_ENABLED=true is not supported yet: audio timecode/expiry formats are unverified',
    );
  }
  if (e.BIBLE_AUDIO_DOWNLOAD_ALLOWED && !e.BIBLE_AUDIO_ENABLED) {
    throw new ConfigError('BIBLE_AUDIO_DOWNLOAD_ALLOWED requires BIBLE_AUDIO_ENABLED');
  }

  const publicAssetOrigins = e.PUBLIC_ASSET_ORIGIN
    ? e.PUBLIC_ASSET_ORIGIN.split(',').map((o) => origin(o.trim(), 'PUBLIC_ASSET_ORIGIN'))
    : [];
  if (prod) {
    if (publicAssetOrigins.length === 0) throw new ConfigError('PUBLIC_ASSET_ORIGIN is required in production');
    if (publicAssetOrigins.some((o) => !o.startsWith('https://'))) {
      throw new ConfigError('PUBLIC_ASSET_ORIGIN must use https in production');
    }
  }

  const corsOrigins = e.CORS_ALLOWED_ORIGINS
    ? e.CORS_ALLOWED_ORIGINS.split(',').map((o) => origin(o.trim(), 'CORS_ALLOWED_ORIGINS'))
    : [];

  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    dataMode: e.DATA_MODE,
    supabase,
    bible: {
      enabled: bibleEnabled,
      apiKey: e.BIBLE_API_KEY ?? null,
      baseUrl,
      defaultTranslation: e.BIBLE_DEFAULT_TRANSLATION,
      cacheEnabled: e.BIBLE_CACHE_ENABLED,
      cacheTtlDays: e.BIBLE_CACHE_TTL_DAYS,
      monthlyBudget: e.BIBLE_MONTHLY_REQUEST_BUDGET,
      audioEnabled: e.BIBLE_AUDIO_ENABLED,
      audioDownloadAllowed: e.BIBLE_AUDIO_DOWNLOAD_ALLOWED,
      commercialApproved: e.BIBLE_COMMERCIAL_APPROVED,
      expectedBibleIds:
        e.BIBLE_BSB_ID || e.BIBLE_BSB_AUDIO_ID
          ? { BSB: { text: e.BIBLE_BSB_ID, audio: e.BIBLE_BSB_AUDIO_ID } }
          : {},
    },
    publicAssetOrigins,
    corsOrigins,
    trustProxyHops: e.TRUST_PROXY_HOPS,
  };
}
