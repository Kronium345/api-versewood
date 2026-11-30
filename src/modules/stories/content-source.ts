/**
 * Builds a StoryManifest from a local content directory:
 *
 *   <dir>/story.json   manifest without computed asset fields:
 *                       assets: [{ id, kind, file }], coverAsset: "<assetId>"
 *   <dir>/rights.json  rights registry entries per asset id
 *   <dir>/<file>       asset files referenced by story.json (relative, inside <dir>)
 *
 * Hashes, sizes, MIME types (sniffed from bytes, never from extension) and immutable
 * content-addressed URLs are computed here, so authors never hand-edit them.
 */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { LIMITS, localId, storyManifestSchema, type Asset, type StoryManifest } from '../../contracts/v1.js';

const MAX_BYTES: Record<Asset['kind'], number> = {
  image: 8 * 1024 * 1024,
  lottie: 2 * 1024 * 1024,
  rive: 5 * 1024 * 1024,
  audio: LIMITS.assetBytes,
};

export const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'application/json': 'json',
  'application/octet-stream': 'riv',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
};

const sourceAssetSchema = z.strictObject({
  id: localId,
  kind: z.enum(['image', 'lottie', 'rive', 'audio']),
  file: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9._/-]+$/)
    .refine((f) => !f.split('/').includes('..') && !f.startsWith('/'), 'must be a relative path inside the story dir'),
});

const sourceSchema = z.looseObject({
  assets: z.array(sourceAssetSchema).min(1).max(LIMITS.assets),
  coverAsset: localId,
});

export const rightsEntrySchema = z.strictObject({
  licenseType: z.string().min(1).max(80),
  creator: z.string().max(200).nullable(),
  sourceUrl: z.url({ protocol: /^https$/ }).nullable(),
  attribution: z.string().max(500).nullable(),
  expiresAt: z.iso.datetime().nullable().optional(),
});
export const rightsFileSchema = z.record(localId, rightsEntrySchema);
export type RightsEntry = z.infer<typeof rightsEntrySchema>;

export class ContentError extends Error {
  override name = 'ContentError';
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(issues.length ? `${message}:\n  - ${issues.join('\n  - ')}` : message);
  }
}

/** Sniff MIME from content. Returns null for anything not explicitly allowed. */
export function sniffMime(kind: Asset['kind'], buf: Buffer): string | null {
  const b = (i: number) => buf[i] ?? -1;
  switch (kind) {
    case 'image':
      if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
      if (b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return 'image/jpeg';
      if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
      return null;
    case 'rive':
      return buf.toString('latin1', 0, 4) === 'RIVE' ? 'application/octet-stream' : null;
    case 'lottie':
      return isSafeLottie(buf) ? 'application/json' : null;
    case 'audio':
      if (buf.toString('latin1', 0, 4) === 'OggS') return 'audio/ogg';
      if (buf.toString('latin1', 4, 8) === 'ftyp') return 'audio/mp4';
      if (buf.toString('latin1', 0, 3) === 'ID3') return 'audio/mpeg';
      if (b(0) === 0xff && (b(1) & 0xe0) === 0xe0) {
        // ADTS AAC has layer bits 00; MPEG audio layer III has 01.
        return (b(1) & 0x06) === 0 ? 'audio/aac' : 'audio/mpeg';
      }
      return null;
  }
}

/**
 * Lottie must be a JSON object with the core animation fields and must not carry
 * expressions (JavaScript strings in "x" properties) or embedded/external assets.
 */
export function isSafeLottie(buf: Buffer): boolean {
  let doc: unknown;
  try {
    doc = JSON.parse(buf.toString('utf8'));
  } catch {
    return false;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false;
  const d = doc as Record<string, unknown>;
  if (typeof d.v !== 'string' || typeof d.fr !== 'number' || !Array.isArray(d.layers)) return false;
  let ok = true;
  const walk = (node: unknown, depth: number): void => {
    if (!ok) return;
    if (depth > 64) {
      ok = false;
      return;
    }
    if (Array.isArray(node)) node.forEach((n) => walk(n, depth + 1));
    else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (k === 'x' && typeof v === 'string') ok = false; // expression
        if ((k === 'p' || k === 'u') && typeof v === 'string' && /^(data:|https?:|\/\/)/i.test(v)) ok = false; // asset refs
        walk(v, depth + 1);
      }
    }
  };
  walk(d, 0);
  return ok;
}

export const sha256Hex = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

export type AssetUrlFor = (a: { storyId: string; contentVersion: number; sha256: string; ext: string }) => string;

/** Object path in storage: stories/<storyId>/<contentVersion>/<sha256>.<ext> */
export function assetObjectPath(storyId: string, contentVersion: number, sha256: string, ext: string): string {
  return `stories/${storyId}/${contentVersion}/${sha256}.${ext}`;
}

export interface BuiltAsset extends Asset {
  file: string;
  objectPath: string;
  data: Buffer;
}

export interface BuiltStory {
  manifest: StoryManifest;
  assets: BuiltAsset[];
  rights: Record<string, RightsEntry>;
}

export async function loadStorySource(dir: string, assetUrlFor: AssetUrlFor): Promise<BuiltStory> {
  const root = path.resolve(dir);
  const raw: unknown = JSON.parse(await readFile(path.join(root, 'story.json'), 'utf8'));
  const src = sourceSchema.safeParse(raw);
  if (!src.success) throw new ContentError('story.json is invalid', formatIssues(src.error));

  const meta = raw as { id?: unknown; contentVersion?: unknown };
  if (typeof meta.id !== 'string' || typeof meta.contentVersion !== 'number') {
    throw new ContentError('story.json needs id and contentVersion');
  }

  const issues: string[] = [];
  const built: BuiltAsset[] = [];
  for (const a of src.data.assets) {
    const full = path.resolve(root, a.file);
    if (!full.startsWith(root + path.sep)) {
      issues.push(`${a.id}: file escapes story directory`);
      continue;
    }
    let data: Buffer;
    try {
      const st = await stat(full);
      if (!st.isFile()) throw new Error('not a file');
      if (st.size > MAX_BYTES[a.kind]) {
        issues.push(`${a.id}: ${st.size} bytes exceeds ${a.kind} limit ${MAX_BYTES[a.kind]}`);
        continue;
      }
      data = await readFile(full);
    } catch {
      issues.push(`${a.id}: cannot read ${a.file}`);
      continue;
    }
    if (data.byteLength === 0) {
      issues.push(`${a.id}: file is empty`);
      continue;
    }
    const mime = sniffMime(a.kind, data);
    if (!mime) {
      issues.push(`${a.id}: content is not an allowed ${a.kind} format`);
      continue;
    }
    const sha256 = sha256Hex(data);
    const ext = EXT_BY_MIME[mime]!;
    built.push({
      id: a.id,
      kind: a.kind,
      url: assetUrlFor({ storyId: meta.id, contentVersion: meta.contentVersion, sha256, ext }),
      sha256,
      bytes: data.byteLength,
      mime,
      file: a.file,
      objectPath: assetObjectPath(meta.id, meta.contentVersion, sha256, ext),
      data,
    });
  }
  if (issues.length) throw new ContentError('asset files are invalid', issues);

  const publicAssets: Asset[] = built.map(({ id, kind, url, sha256, bytes, mime }) => ({ id, kind, url, sha256, bytes, mime }));
  const cover = publicAssets.find((a) => a.id === src.data.coverAsset);
  if (!cover) throw new ContentError(`coverAsset ${src.data.coverAsset} is not listed in assets`);

  const candidate = { ...(raw as object), assets: publicAssets, coverAsset: cover };
  const parsed = storyManifestSchema.safeParse(candidate);
  if (!parsed.success) throw new ContentError('manifest is invalid', formatIssues(parsed.error));

  const size = Buffer.byteLength(JSON.stringify(parsed.data));
  if (size > LIMITS.manifestBytes) throw new ContentError(`manifest is ${size} bytes, limit ${LIMITS.manifestBytes}`);

  let rights: Record<string, RightsEntry> = {};
  try {
    const r = rightsFileSchema.safeParse(JSON.parse(await readFile(path.join(root, 'rights.json'), 'utf8')));
    if (!r.success) throw new ContentError('rights.json is invalid', formatIssues(r.error));
    rights = r.data;
  } catch (err) {
    if (err instanceof ContentError) throw err;
    throw new ContentError('rights.json is missing or unreadable');
  }
  const missingRights = built.filter((a) => !rights[a.id]).map((a) => `${a.id}: no rights entry`);
  if (missingRights.length) throw new ContentError('rights.json is incomplete', missingRights);

  return { manifest: parsed.data, assets: built, rights };
}

export function formatIssues(error: z.ZodError): string[] {
  return error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
}
