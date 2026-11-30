/**
 * Normalizes an API.Bible passage response (content-type=json) into ordered verses.
 *
 * Documented shape (docs.api.bible, content output formats):
 *   tag node   { type: "tag", name: "para"|"verse"|"char"|"note"|..., attrs?, items? }
 *   text node  { type: "text", text: "...", attrs?: { verseId: "GEN.1.1", verseOrgIds: [...] } }
 * Verse markers (name "verse") carry the displayed number; the text that belongs to a
 * verse is the text nodes with attrs.verseId. Anything we cannot attribute confidently
 * aborts normalization (-> 502) rather than risk misquoting Scripture.
 *
 * Text is never rewritten: only whitespace runs are collapsed and lines trimmed.
 * Paragraph/poetry-line breaks inside one verse become "\n".
 */
import { z } from 'zod';
import { compareVerses, parsePassageId, parseVerseId, verseInRange, type VerseRef } from '../../lib/passage-id.js';

export const FORMAT_VERSION = 1;

export class NormalizationError extends Error {
  override name = 'NormalizationError';
}

const passageResponseSchema = z.looseObject({
  data: z.looseObject({
    id: z.string(),
    bibleId: z.string(),
    reference: z.string().min(1).max(200),
    content: z.union([z.string(), z.array(z.unknown())]),
    verseCount: z.number().int().min(1).max(200),
    copyright: z.string(),
  }),
});

// Section headings and other non-verse paragraph styles whose text is not verse text.
const HEADING_STYLE = /^(s[1-4]?|ms[1-3]?|mr|r|sr|sp|d|mt[1-4]?|mte[1-4]?|cl|cd|qa|is[1-2]?|ip|imt[1-4]?)$/;
const SKIP_TAGS = new Set(['verse', 'note', 'chapter']);
const MAX_NODES = 50_000;
const MAX_DEPTH = 40;

export interface NormalizedPassage {
  reference: string;
  copyright: string;
  verses: { id: string; text: string }[];
}

export interface ExpectedPassage {
  passageId: string;
  bibleId: string;
}

export function normalizePassage(raw: unknown, expected: ExpectedPassage): NormalizedPassage {
  const parsed = passageResponseSchema.safeParse(raw);
  if (!parsed.success) throw new NormalizationError('unexpected passage response shape');
  const d = parsed.data.data;

  if (d.bibleId !== expected.bibleId) throw new NormalizationError('bibleId mismatch');
  // API.Bible truncates long passages and reports the returned range in `id`.
  if (d.id !== expected.passageId) throw new NormalizationError('returned passage range differs (truncated?)');

  const copyright = d.copyright.trim();
  if (!copyright) throw new NormalizationError('missing copyright');
  if (/[<>]/.test(copyright) || /[<>]/.test(d.reference)) throw new NormalizationError('markup in attribution');

  let content: unknown = d.content;
  if (typeof content === 'string') {
    try {
      content = JSON.parse(content);
    } catch {
      throw new NormalizationError('content is not JSON');
    }
  }
  if (!Array.isArray(content)) throw new NormalizationError('content is not an array');

  const range = parsePassageId(expected.passageId);
  if (!range) throw new NormalizationError('invalid expected passage id');

  const order: string[] = [];
  const parts = new Map<string, string[]>();
  let lastVerse: string | null = null;
  let lastRef: VerseRef | null = null;
  let blockBreak = false;
  let nodes = 0;

  const append = (verseId: string, text: string) => {
    if (verseId !== lastVerse) {
      if (parts.has(verseId)) throw new NormalizationError('verse text is out of order');
      const ref = parseVerseId(verseId);
      if (!ref) throw new NormalizationError('invalid verse id');
      if (!verseInRange(ref, range)) throw new NormalizationError('verse outside requested range');
      if (lastRef && compareVerses(ref, lastRef) <= 0) throw new NormalizationError('verses not ascending');
      order.push(verseId);
      parts.set(verseId, []);
      lastVerse = verseId;
      lastRef = ref;
      blockBreak = false;
    }
    const list = parts.get(verseId)!;
    if (blockBreak && list.length > 0) list.push('\n');
    blockBreak = false;
    list.push(text);
  };

  const walk = (node: unknown, depth: number, skip: boolean): void => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw new NormalizationError('content too large or deep');
    if (!node || typeof node !== 'object' || Array.isArray(node)) throw new NormalizationError('invalid node');
    const n = node as { type?: unknown; name?: unknown; text?: unknown; attrs?: unknown; items?: unknown };
    const attrs = n.attrs && typeof n.attrs === 'object' ? (n.attrs as Record<string, unknown>) : {};

    if (n.type === 'text') {
      if (typeof n.text !== 'string') throw new NormalizationError('text node without text');
      if (skip) return;
      const verseId = attrs.verseId;
      if (typeof verseId === 'string') {
        append(verseId, n.text);
      } else if (n.text.trim() !== '') {
        throw new NormalizationError('text not attributable to a verse');
      }
      return;
    }

    if (n.type !== 'tag' || typeof n.name !== 'string') throw new NormalizationError('unknown node type');
    const items = n.items === undefined ? [] : n.items;
    if (!Array.isArray(items)) throw new NormalizationError('items is not an array');

    const style = typeof attrs.style === 'string' ? attrs.style : '';
    const isBlock = n.name === 'para';
    const skipChildren = skip || SKIP_TAGS.has(n.name) || (isBlock && HEADING_STYLE.test(style));
    if (isBlock) blockBreak = true;
    for (const child of items) walk(child, depth + 1, skipChildren);
    if (isBlock) blockBreak = true;
  };

  for (const node of content) walk(node, 0, false);

  const verses = order.map((id) => ({ id, text: cleanText(parts.get(id)!.join('')) }));
  if (verses.length === 0) throw new NormalizationError('no verses');
  if (verses.some((v) => v.text === '')) throw new NormalizationError('empty verse text');
  if (verses.length !== d.verseCount) throw new NormalizationError('verse count mismatch');

  return { reference: d.reference.trim(), copyright, verses };
}

function cleanText(s: string): string {
  return s
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\v]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
}
