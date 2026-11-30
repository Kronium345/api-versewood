/**
 * Public API contract v1 — the source of truth shared with the mobile app
 * (versewood/AGENTS.md). Change only additively, or bump the version.
 * `npm run contracts:export` writes contracts/v1.schema.json from these schemas.
 */
import { z } from 'zod';
import { USFM_BOOKS, isPassageId, parseChapterId, parsePassageId, rangeContains } from '../lib/passage-id.js';

export const CONTRACT_VERSION = 1;
export const SCHEMA_VERSION = 1;

export const LIMITS = {
  manifestBytes: 512 * 1024,
  assets: 200,
  scenes: 30,
  layersPerScene: 20,
  hotspotsPerScene: 20,
  captionsPerVariant: 300,
  passageIds: 50,
  themes: 10,
  relatedStories: 20,
  reflectionQuestions: 10,
  assetBytes: 50 * 1024 * 1024,
} as const;

const EPS = 1e-9;

export const storySlug = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'must be a lowercase slug');

export const localId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/, 'must be a lowercase identifier');

export const passageId = z.string().refine(isPassageId, 'must be a USFM passage id like MRK.4.35-MRK.4.41');
export const chapterId = z.string().refine((s) => parseChapterId(s) !== null, 'must be a USFM chapter id like MRK.4');
export const translationCode = z.string().regex(/^[A-Z0-9]{2,12}$/);

const plainText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    // No markup: manifests carry plain text only.
    .refine((s) => !/[<>]/.test(s), 'must not contain markup')
    .refine((s) => s.trim().length > 0, 'must not be blank');

export const modeSchema = z.enum(['discover', 'explore', 'reflect']);
export type Mode = z.infer<typeof modeSchema>;

export const ASSET_MIME: Record<'image' | 'lottie' | 'rive' | 'audio', readonly string[]> = {
  image: ['image/png', 'image/jpeg', 'image/webp'],
  lottie: ['application/json'],
  rive: ['application/octet-stream'],
  audio: ['audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg'],
};

export const assetSchema = z
  .strictObject({
    id: localId,
    kind: z.enum(['image', 'lottie', 'rive', 'audio']),
    url: z.url({ protocol: /^https?$/ }).max(2048),
    sha256: z.string().regex(/^[a-f0-9]{64}$/, 'must be lowercase hex sha-256'),
    bytes: z.number().int().positive().max(LIMITS.assetBytes),
    mime: z.string(),
  })
  .superRefine((a, ctx) => {
    if (!ASSET_MIME[a.kind].includes(a.mime)) {
      ctx.addIssue({ code: 'custom', path: ['mime'], message: `mime ${a.mime} not allowed for ${a.kind}` });
    }
  });
export type Asset = z.infer<typeof assetSchema>;

const unit = z.number().min(0).max(1);
const rectShape = { x: unit, y: unit, width: unit.positive(), height: unit.positive() };

export const layerSchema = z.strictObject({
  ...rectShape,
  id: localId,
  assetId: localId,
  zIndex: z.number().int().min(0).max(1000),
  animation: z.enum(['none', 'sway', 'float', 'fade', 'pulse']).optional(),
  loop: z.boolean().optional(),
});
export type Layer = z.infer<typeof layerSchema>;

export const hotspotActionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('play-animation'), layerId: localId }),
  z.strictObject({ type: z.literal('play-audio'), assetId: localId }),
  z.strictObject({ type: z.literal('reveal-text'), text: plainText(500) }),
  z.strictObject({ type: z.literal('next-scene') }),
]);

export const hotspotSchema = z.strictObject({
  ...rectShape,
  id: localId,
  label: plainText(80),
  action: hotspotActionSchema,
});
export type Hotspot = z.infer<typeof hotspotSchema>;

export const captionSchema = z.strictObject({
  startMs: z.number().int().min(0),
  endMs: z.number().int().min(0),
  text: plainText(300),
});

export const sceneVariantSchema = z.strictObject({
  text: plainText(4000),
  narrationAssetId: localId.optional(),
  captions: z.array(captionSchema).max(LIMITS.captionsPerVariant).optional(),
});
export type SceneVariant = z.infer<typeof sceneVariantSchema>;

const variantsSchema = z.strictObject({
  discover: sceneVariantSchema.optional(),
  explore: sceneVariantSchema.optional(),
  reflect: sceneVariantSchema.optional(),
});

export const sceneSchema = z.strictObject({
  id: localId,
  title: plainText(120),
  passageIds: z.array(passageId).max(LIMITS.passageIds),
  layers: z.array(layerSchema).max(LIMITS.layersPerScene),
  hotspots: z.array(hotspotSchema).max(LIMITS.hotspotsPerScene),
  ambientAssetId: localId.optional(),
  variants: variantsSchema,
});
export type Scene = z.infer<typeof sceneSchema>;

const summaryShape = {
  id: storySlug,
  title: plainText(120),
  description: plainText(600),
  testament: z.enum(['old', 'new']),
  reference: plainText(80),
  coverAsset: assetSchema,
  themes: z.array(plainText(40)).max(LIMITS.themes),
  estimatedMinutes: z.number().int().min(1).max(120),
  modes: z.array(modeSchema).min(1).max(3),
  contentVersion: z.number().int().min(1),
};

export const storySummarySchema = z.strictObject(summaryShape);
export type StorySummary = z.infer<typeof storySummarySchema>;

const baseManifestSchema = z.strictObject({
  ...summaryShape,
  schemaVersion: z.literal(SCHEMA_VERSION),
  aspectRatio: z.number().positive().min(0.25).max(4),
  assets: z.array(assetSchema).min(1).max(LIMITS.assets),
  passageIds: z.array(passageId).min(1).max(LIMITS.passageIds),
  scenes: z.array(sceneSchema).min(1).max(LIMITS.scenes),
  reflectionQuestions: z.strictObject({
    discover: z.array(plainText(300)).min(1).max(LIMITS.reflectionQuestions).optional(),
    explore: z.array(plainText(300)).min(1).max(LIMITS.reflectionQuestions).optional(),
    reflect: z.array(plainText(300)).min(1).max(LIMITS.reflectionQuestions).optional(),
  }),
  memoryVerseId: passageId.optional(),
  relatedStoryIds: z.array(storySlug).max(LIMITS.relatedStories),
});

function checkRect(r: { x: number; y: number; width: number; height: number }): boolean {
  return r.x + r.width <= 1 + EPS && r.y + r.height <= 1 + EPS;
}

function duplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const v of values) (seen.has(v) ? dup : seen).add(v);
  return [...dup];
}

export const storyManifestSchema = baseManifestSchema.superRefine((m, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });

  for (const d of duplicates(m.modes)) issue(['modes'], `duplicate mode ${d}`);
  for (const d of duplicates(m.themes)) issue(['themes'], `duplicate theme ${d}`);
  for (const d of duplicates(m.assets.map((a) => a.id))) issue(['assets'], `duplicate asset id ${d}`);
  for (const d of duplicates(m.scenes.map((s) => s.id))) issue(['scenes'], `duplicate scene id ${d}`);
  for (const d of duplicates(m.passageIds)) issue(['passageIds'], `duplicate passage id ${d}`);
  for (const d of duplicates(m.relatedStoryIds)) issue(['relatedStoryIds'], `duplicate related story ${d}`);
  if (m.relatedStoryIds.includes(m.id)) issue(['relatedStoryIds'], 'story cannot relate to itself');

  const assets = new Map(m.assets.map((a) => [a.id, a]));
  const cover = assets.get(m.coverAsset.id);
  if (!cover) issue(['coverAsset', 'id'], 'cover asset must be listed in assets');
  else if (JSON.stringify(cover) !== JSON.stringify(m.coverAsset)) issue(['coverAsset'], 'cover asset differs from assets entry');
  else if (cover.kind !== 'image') issue(['coverAsset', 'kind'], 'cover asset must be an image');

  const urls = duplicates(m.assets.map((a) => a.url));
  for (const u of urls) issue(['assets'], `duplicate asset url ${u} (identical files must share one asset id)`);

  const expectAsset = (path: (string | number)[], id: string, kinds: Asset['kind'][]) => {
    const a = assets.get(id);
    if (!a) issue(path, `unknown asset ${id}`);
    else if (!kinds.includes(a.kind)) issue(path, `asset ${id} must be ${kinds.join('/')}`);
  };

  const storyRanges = m.passageIds.map((p) => parsePassageId(p)).filter((r) => r !== null);
  const modes = new Set(m.modes);

  m.scenes.forEach((scene, si) => {
    const sp = ['scenes', si];
    for (const d of duplicates(scene.layers.map((l) => l.id))) issue([...sp, 'layers'], `duplicate layer id ${d}`);
    for (const d of duplicates(scene.hotspots.map((h) => h.id))) issue([...sp, 'hotspots'], `duplicate hotspot id ${d}`);
    for (const d of duplicates(scene.passageIds)) issue([...sp, 'passageIds'], `duplicate passage id ${d}`);

    scene.passageIds.forEach((p, pi) => {
      const r = parsePassageId(p);
      if (r && !storyRanges.some((sr) => rangeContains(sr, r))) {
        issue([...sp, 'passageIds', pi], `scene passage ${p} is outside the story passages`);
      }
    });

    const layerIds = new Set(scene.layers.map((l) => l.id));
    scene.layers.forEach((l, li) => {
      if (!checkRect(l)) issue([...sp, 'layers', li], 'layer rectangle exceeds scene bounds');
      expectAsset([...sp, 'layers', li, 'assetId'], l.assetId, ['image', 'lottie', 'rive']);
    });
    scene.hotspots.forEach((h, hi) => {
      if (!checkRect(h)) issue([...sp, 'hotspots', hi], 'hotspot rectangle exceeds scene bounds');
      if (h.action.type === 'play-animation' && !layerIds.has(h.action.layerId)) {
        issue([...sp, 'hotspots', hi, 'action', 'layerId'], `unknown layer ${h.action.layerId}`);
      }
      if (h.action.type === 'play-audio') expectAsset([...sp, 'hotspots', hi, 'action', 'assetId'], h.action.assetId, ['audio']);
    });
    if (scene.ambientAssetId) expectAsset([...sp, 'ambientAssetId'], scene.ambientAssetId, ['audio']);

    // Every scene carries exactly the story's modes.
    const variantModes = Object.keys(scene.variants) as Mode[];
    for (const mode of variantModes) {
      if (!modes.has(mode)) issue([...sp, 'variants', mode], `variant for mode ${mode} not offered by story`);
    }
    for (const mode of modes) {
      if (!scene.variants[mode]) issue([...sp, 'variants'], `missing variant for mode ${mode}`);
    }

    for (const mode of variantModes) {
      const v = scene.variants[mode]!;
      const vp = [...sp, 'variants', mode];
      if (v.narrationAssetId) expectAsset([...vp, 'narrationAssetId'], v.narrationAssetId, ['audio']);
      if (v.captions && !v.narrationAssetId) issue([...vp, 'captions'], 'captions require narration');
      let prevEnd = 0;
      v.captions?.forEach((c, ci) => {
        if (c.endMs <= c.startMs) issue([...vp, 'captions', ci], 'caption endMs must be after startMs');
        if (c.startMs < prevEnd) issue([...vp, 'captions', ci], 'captions must be ordered and non-overlapping');
        prevEnd = c.endMs;
      });
    }
  });

  for (const mode of Object.keys(m.reflectionQuestions) as Mode[]) {
    if (!modes.has(mode)) issue(['reflectionQuestions', mode], `questions for mode ${mode} not offered by story`);
  }
});
export type StoryManifest = z.infer<typeof storyManifestSchema>;

export function summaryOf(m: StoryManifest): StorySummary {
  return {
    id: m.id,
    title: m.title,
    description: m.description,
    testament: m.testament,
    reference: m.reference,
    coverAsset: m.coverAsset,
    themes: m.themes,
    estimatedMinutes: m.estimatedMinutes,
    modes: m.modes,
    contentVersion: m.contentVersion,
  };
}

/** All passage ids a manifest references (story, scenes, memory verse). */
export function manifestPassageIds(m: StoryManifest): string[] {
  const ids = new Set<string>(m.passageIds);
  for (const s of m.scenes) for (const p of s.passageIds) ids.add(p);
  if (m.memoryVerseId) ids.add(m.memoryVerseId);
  return [...ids];
}

// ---------------------------------------------------------------------------
// Scripture
// ---------------------------------------------------------------------------

export const translationSchema = z.strictObject({
  code: translationCode,
  name: z.string().min(1).max(200),
  copyright: z.string().min(1).max(2000),
  audioAvailable: z.boolean(),
});
export type Translation = z.infer<typeof translationSchema>;

export const scripturePassageSchema = z.strictObject({
  translation: translationCode,
  passageId,
  reference: z.string().min(1).max(200),
  copyright: z.string().min(1).max(2000),
  attributionUrl: z.url({ protocol: /^https$/ }),
  verses: z
    .array(z.strictObject({ id: z.string().refine(isPassageId), text: z.string().min(1) }))
    .min(1)
    .max(200),
  cacheExpiresAt: z.iso.datetime().nullable(),
});
export type ScripturePassage = z.infer<typeof scripturePassageSchema>;

export const scriptureAudioSchema = z.strictObject({
  translation: translationCode,
  chapterId,
  resourceUrl: z.url({ protocol: /^https$/ }),
  expiresAt: z.iso.datetime().nullable(),
  timecodes: z.array(
    z.strictObject({ verseId: z.string().refine(isPassageId), startMs: z.number().int().min(0), endMs: z.number().int().min(0) }),
  ),
  copyright: z.string().min(1),
  downloadAllowed: z.boolean(),
});
export type ScriptureAudio = z.infer<typeof scriptureAudioSchema>;

// ---------------------------------------------------------------------------
// Envelopes and query params
// ---------------------------------------------------------------------------

export const errorCodes = [
  'BAD_REQUEST',
  'NOT_FOUND',
  'RATE_LIMITED',
  'QUOTA_EXCEEDED',
  'UPSTREAM_ERROR',
  'SCRIPTURE_UNAVAILABLE',
  'AUDIO_UNAVAILABLE',
  'SERVICE_UNAVAILABLE',
  'PAYLOAD_TOO_LARGE',
  'INTERNAL_ERROR',
  'UNAUTHENTICATED',
  'ACCOUNT_LIMIT',
  'ACCOUNTS_UNAVAILABLE',
] as const;
export type ErrorCode = (typeof errorCodes)[number];

export const errorEnvelopeSchema = z.strictObject({
  error: z.strictObject({
    code: z.enum(errorCodes),
    message: z.string(),
    requestId: z.string(),
  }),
});

export const dataEnvelope = <T extends z.ZodType>(schema: T) => z.strictObject({ data: schema });

export const healthSchema = z.strictObject({ status: z.literal('ok') });
export const storyListSchema = z.strictObject({ items: z.array(storySummarySchema), nextCursor: z.string().nullable() });
export const translationListSchema = z.strictObject({ items: z.array(translationSchema) });

export const listStoriesQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.string().min(1).max(200).optional(),
});

export const translationQuery = z.strictObject({
  translation: translationCode.optional(),
});

// ---------------------------------------------------------------------------
// Optional parent accounts (app plan 03). Every route needs
// "Authorization: Bearer <Supabase access token>"; the user id comes only from the token.
// ---------------------------------------------------------------------------

export const accountProgressSchema = z.strictObject({
  storyId: storySlug,
  contentVersion: z.number().int().positive(),
  sceneId: localId,
  completed: z.boolean(),
  updatedAt: z.iso.datetime(),
});

export const accountBookmarkSchema = z.strictObject({
  storyId: storySlug,
  createdAt: z.iso.datetime(),
});

export const accountLibrarySchema = z.strictObject({
  progress: z.array(accountProgressSchema),
  bookmarks: z.array(accountBookmarkSchema),
});

/** PUT /v1/me/progress/:storyId body. */
export const progressBody = accountProgressSchema.omit({ storyId: true });

export type AccountProgress = z.infer<typeof accountProgressSchema>;
export type AccountBookmark = z.infer<typeof accountBookmarkSchema>;
export type AccountLibrary = z.infer<typeof accountLibrarySchema>;

export { USFM_BOOKS };
