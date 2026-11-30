import { describe, expect, it } from 'vitest';
import { chaptersOf, isPassageId, parseChapterId, parsePassageId, rangeContains } from '../../src/lib/passage-id.js';

describe('passage ids', () => {
  it.each(['MRK.4.35-MRK.4.41', 'MRK.4.35', 'GEN.1.1-GEN.2.3', '1CO.13.4-1CO.13.7', 'PSA.23.1-PSA.23.6'])(
    'accepts %s',
    (id) => expect(isPassageId(id)).toBe(true),
  );

  it.each([
    'MRK.4.41-MRK.4.35', // descending
    'MRK.4.35-MRK.4.35', // non-canonical single verse range
    'MRK.4.35-LUK.8.25', // cross-book
    'XYZ.1.1', // unknown book
    'mrk.4.35',
    'MRK.0.1',
    'MRK.4',
    'MRK.4.35-',
    'MRK.4.35-MRK.4.36-MRK.4.37',
    '../bibles',
    'MRK.4.35?x=1',
    '',
  ])('rejects %s', (id) => expect(isPassageId(id)).toBe(false));

  it('checks containment and chapters', () => {
    const story = parsePassageId('MRK.4.35-MRK.4.41')!;
    expect(rangeContains(story, parsePassageId('MRK.4.37')!)).toBe(true);
    expect(rangeContains(story, parsePassageId('MRK.4.39-MRK.5.1')!)).toBe(false);
    expect(chaptersOf(parsePassageId('MRK.4.35-MRK.5.2')!)).toEqual(['MRK.4', 'MRK.5']);
    expect(parseChapterId('MRK.4')).toEqual({ book: 'MRK', chapter: 4 });
    expect(parseChapterId('MRK.4.1')).toBeNull();
  });
});
