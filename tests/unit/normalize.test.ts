import { describe, expect, it } from 'vitest';
import { normalizePassage } from '../../src/modules/scripture/normalize.js';

// Synthetic, docs-shaped fixtures. Placeholder text only (never real translation text).
const verse = (book: string, c: number, v: number) => ({
  name: 'verse',
  type: 'tag',
  attrs: { number: String(v), style: 'v', sid: `${book} ${c}:${v}` },
  items: [{ text: String(v), type: 'text' }],
});
const text = (t: string, verseId?: string) => ({ text: t, type: 'text', ...(verseId ? { attrs: { verseId, verseOrgIds: [verseId] } } : {}) });
const para = (style: string, items: unknown[]) => ({ name: 'para', type: 'tag', attrs: { style }, items });

function response(id: string, content: unknown, verseCount: number, extra: Record<string, unknown> = {}) {
  return {
    data: { id, bibleId: 'bible-1', orgId: id, reference: 'Reference 1:1', content, verseCount, copyright: '  Public Domain  ', ...extra },
    meta: { fumsToken: 'tok' },
  };
}

const expected = (passageId: string) => ({ passageId, bibleId: 'bible-1' });

describe('normalizePassage', () => {
  it('extracts verses in order, preserving punctuation and skipping verse numbers', () => {
    const raw = response(
      'MRK.4.35-MRK.4.36',
      [para('p', [verse('MRK', 4, 35), text('Alpha, “beta”— gamma; ', 'MRK.4.35'), verse('MRK', 4, 36), text('Delta! Epsilon?', 'MRK.4.36')])],
      2,
    );
    const out = normalizePassage(raw, expected('MRK.4.35-MRK.4.36'));
    expect(out).toEqual({
      reference: 'Reference 1:1',
      copyright: 'Public Domain',
      verses: [
        { id: 'MRK.4.35', text: 'Alpha, “beta”— gamma;' },
        { id: 'MRK.4.36', text: 'Delta! Epsilon?' },
      ],
    });
  });

  it('joins words-of-Jesus char spans and keeps poetry lines as newlines', () => {
    const raw = response(
      'PSA.1.1-PSA.1.2',
      [
        para('q1', [verse('PSA', 1, 1), text('Line one ', 'PSA.1.1'), { name: 'char', type: 'tag', attrs: { style: 'wj' }, items: [text('spoken', 'PSA.1.1')] }]),
        para('q2', [text('line two.', 'PSA.1.1')]),
        para('q1', [verse('PSA', 1, 2), text('Next   verse\t here.', 'PSA.1.2')]),
      ],
      2,
    );
    const out = normalizePassage(raw, expected('PSA.1.1-PSA.1.2'));
    expect(out.verses).toEqual([
      { id: 'PSA.1.1', text: 'Line one spoken\nline two.' },
      { id: 'PSA.1.2', text: 'Next verse here.' },
    ]);
  });

  it('skips section headings and footnotes', () => {
    const raw = response(
      'MRK.4.35',
      [
        para('s1', [text('A Section Heading')]),
        para('p', [
          verse('MRK', 4, 35),
          text('Body text', 'MRK.4.35'),
          { name: 'note', type: 'tag', attrs: { style: 'f' }, items: [text('footnote text')] },
          text('.', 'MRK.4.35'),
        ]),
      ],
      1,
    );
    expect(normalizePassage(raw, expected('MRK.4.35')).verses).toEqual([{ id: 'MRK.4.35', text: 'Body text.' }]);
  });

  it('handles chapter transitions within a range', () => {
    const raw = response(
      'MRK.4.41-MRK.5.1',
      [
        para('p', [verse('MRK', 4, 41), text('End of chapter.', 'MRK.4.41')]),
        { name: 'chapter', type: 'tag', attrs: { number: '5', style: 'c' }, items: [text('5')] },
        para('p', [verse('MRK', 5, 1), text('Start of chapter.', 'MRK.5.1')]),
      ],
      2,
    );
    expect(normalizePassage(raw, expected('MRK.4.41-MRK.5.1')).verses.map((v) => v.id)).toEqual(['MRK.4.41', 'MRK.5.1']);
  });

  it('accepts content delivered as a JSON string (swagger types it as string)', () => {
    const content = JSON.stringify([para('p', [verse('MRK', 4, 35), text('Body.', 'MRK.4.35')])]);
    expect(normalizePassage(response('MRK.4.35', content, 1), expected('MRK.4.35')).verses).toHaveLength(1);
  });

  const good = () => [para('p', [verse('MRK', 4, 35), text('A.', 'MRK.4.35'), verse('MRK', 4, 36), text('B.', 'MRK.4.36')])];

  it.each<[string, unknown, string, RegExp]>([
    ['truncated range', response('MRK.4.35', good(), 2), 'MRK.4.35-MRK.4.36', /truncated/],
    ['bible mismatch', response('MRK.4.35-MRK.4.36', good(), 2, { bibleId: 'other' }), 'MRK.4.35-MRK.4.36', /bibleId/],
    ['missing copyright', response('MRK.4.35-MRK.4.36', good(), 2, { copyright: ' ' }), 'MRK.4.35-MRK.4.36', /copyright/],
    ['markup in copyright', response('MRK.4.35-MRK.4.36', good(), 2, { copyright: '<b>x</b>' }), 'MRK.4.35-MRK.4.36', /markup/],
    ['verse count mismatch', response('MRK.4.35-MRK.4.36', good(), 3), 'MRK.4.35-MRK.4.36', /verse count/],
    ['unattributed text', response('MRK.4.35-MRK.4.36', [para('p', [text('orphan words')]), ...good()], 2), 'MRK.4.35-MRK.4.36', /not attributable/],
    [
      'verse outside range',
      response('MRK.4.35-MRK.4.36', [para('p', [text('A.', 'MRK.4.35'), text('Z.', 'MRK.4.40')])], 2),
      'MRK.4.35-MRK.4.36',
      /outside requested range/,
    ],
    [
      'out of order verses',
      response('MRK.4.35-MRK.4.36', [para('p', [text('B.', 'MRK.4.36'), text('A.', 'MRK.4.35')])], 2),
      'MRK.4.35-MRK.4.36',
      /not ascending/,
    ],
    [
      'verse resumes after another',
      response('MRK.4.35-MRK.4.36', [para('p', [text('A.', 'MRK.4.35'), text('B.', 'MRK.4.36'), text('A2.', 'MRK.4.35')])], 2),
      'MRK.4.35-MRK.4.36',
      /out of order/,
    ],
    ['unknown node type', response('MRK.4.35', [{ type: 'script', text: 'x' }], 1), 'MRK.4.35', /unknown node/],
    ['non-array content', response('MRK.4.35', { html: '<p>' }, 1), 'MRK.4.35', /shape|array/],
    ['missing data', { meta: {} }, 'MRK.4.35', /shape/],
    ['invalid JSON string content', response('MRK.4.35', '<p>html</p>', 1), 'MRK.4.35', /not JSON/],
  ])('rejects %s', (_name, raw, id, pattern) => {
    expect(() => normalizePassage(raw, expected(id))).toThrow(pattern);
  });
});
