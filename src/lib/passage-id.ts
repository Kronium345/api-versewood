/**
 * USFM-style Scripture identifiers as used by API.Bible:
 *   verse id   BOOK.C.V            e.g. MRK.4.35
 *   passage id BOOK.C.V-BOOK.C.V   e.g. MRK.4.35-MRK.4.41  (or a single verse id)
 *   chapter id BOOK.C              e.g. MRK.4
 * Ranges are restricted to a single book and must be ascending.
 */

export const USFM_BOOKS = [
  'GEN', 'EXO', 'LEV', 'NUM', 'DEU', 'JOS', 'JDG', 'RUT', '1SA', '2SA', '1KI', '2KI',
  '1CH', '2CH', 'EZR', 'NEH', 'EST', 'JOB', 'PSA', 'PRO', 'ECC', 'SNG', 'ISA', 'JER',
  'LAM', 'EZK', 'DAN', 'HOS', 'JOL', 'AMO', 'OBA', 'JON', 'MIC', 'NAM', 'HAB', 'ZEP',
  'HAG', 'ZEC', 'MAL', 'MAT', 'MRK', 'LUK', 'JHN', 'ACT', 'ROM', '1CO', '2CO', 'GAL',
  'EPH', 'PHP', 'COL', '1TH', '2TH', '1TI', '2TI', 'TIT', 'PHM', 'HEB', 'JAS', '1PE',
  '2PE', '1JN', '2JN', '3JN', 'JUD', 'REV',
] as const;

export type UsfmBook = (typeof USFM_BOOKS)[number];

const BOOK_INDEX = new Map<string, number>(USFM_BOOKS.map((b, i) => [b, i]));

export interface VerseRef {
  book: UsfmBook;
  chapter: number;
  verse: number;
}

export interface PassageRange {
  start: VerseRef;
  end: VerseRef;
}

const VERSE_RE = /^([1-4A-Z]{3})\.([1-9][0-9]{0,2})\.([1-9][0-9]{0,2})$/;
const CHAPTER_RE = /^([1-4A-Z]{3})\.([1-9][0-9]{0,2})$/;

export function parseVerseId(id: string): VerseRef | null {
  const m = VERSE_RE.exec(id);
  if (!m) return null;
  const book = m[1] as UsfmBook;
  if (!BOOK_INDEX.has(book)) return null;
  return { book, chapter: Number(m[2]), verse: Number(m[3]) };
}

export function compareVerses(a: VerseRef, b: VerseRef): number {
  return (
    (BOOK_INDEX.get(a.book)! - BOOK_INDEX.get(b.book)!) ||
    a.chapter - b.chapter ||
    a.verse - b.verse
  );
}

export function parsePassageId(id: string): PassageRange | null {
  if (id.length > 40) return null;
  const parts = id.split('-');
  if (parts.length > 2) return null;
  const start = parseVerseId(parts[0] ?? '');
  const end = parts.length === 2 ? parseVerseId(parts[1] ?? '') : start;
  if (!start || !end) return null;
  if (start.book !== end.book) return null;
  if (compareVerses(start, end) > 0) return null;
  // A range written as X-X is non-canonical; require the single-verse form.
  if (parts.length === 2 && compareVerses(start, end) === 0) return null;
  return { start, end };
}

export function isPassageId(id: string): boolean {
  return parsePassageId(id) !== null;
}

export function parseChapterId(id: string): { book: UsfmBook; chapter: number } | null {
  const m = CHAPTER_RE.exec(id);
  if (!m) return null;
  const book = m[1] as UsfmBook;
  if (!BOOK_INDEX.has(book)) return null;
  return { book, chapter: Number(m[2]) };
}

export function verseInRange(v: VerseRef, r: PassageRange): boolean {
  return compareVerses(v, r.start) >= 0 && compareVerses(v, r.end) <= 0;
}

export function rangeContains(outer: PassageRange, inner: PassageRange): boolean {
  return verseInRange(inner.start, outer) && verseInRange(inner.end, outer);
}

/** Chapter ids (BOOK.C) spanned by a passage range. */
export function chaptersOf(r: PassageRange): string[] {
  const out: string[] = [];
  for (let c = r.start.chapter; c <= r.end.chapter; c++) out.push(`${r.start.book}.${c}`);
  return out;
}
