/**
 * Local fixture mode: provider-shaped responses with obviously placeholder text, run
 * through the real normalization pipeline. This is NOT Scripture and must never be
 * presented as such; production config rejects fixtures mode.
 */
import { UpstreamFailure } from '../../lib/errors.js';
import { parsePassageId } from '../../lib/passage-id.js';
import type { TranslationRecord } from './policy.js';
import type { ScriptureProvider } from './provider.js';

export const FIXTURE_BIBLE_ID = 'fixture-bsb-placeholder';

export const FIXTURE_TRANSLATION: TranslationRecord = {
  code: 'BSB',
  providerBibleId: FIXTURE_BIBLE_ID,
  providerAudioBibleId: null,
  name: 'Berean Standard Bible (local fixture — placeholder text)',
  copyright: 'Local development fixture. Placeholder text only; not Scripture. Real attribution comes from API.Bible.',
  attributionUrl: 'https://example.com/versewood-fixture-attribution',
  enabled: true,
  cacheAllowed: false,
  maxCacheDays: null,
  audioAllowed: false,
  audioDownloadAllowed: false,
  commercialAllowed: false,
  policyVerifiedAt: '2026-11-30T00:00:00.000Z',
};

export class FixtureScriptureProvider implements ScriptureProvider {
  calls = 0;

  fetchPassage(bibleId: string, passageId: string): Promise<unknown> {
    this.calls++;
    const r = parsePassageId(passageId);
    if (bibleId !== FIXTURE_BIBLE_ID || !r) return Promise.reject(new UpstreamFailure('not found', 'status', 404));
    if (r.start.chapter !== r.end.chapter) {
      return Promise.reject(new UpstreamFailure('fixture supports single-chapter ranges only', 'status', 404));
    }
    const content: unknown[] = [];
    const items: unknown[] = [];
    for (let v = r.start.verse; v <= r.end.verse; v++) {
      const verseId = `${r.start.book}.${r.start.chapter}.${v}`;
      items.push(
        { name: 'verse', type: 'tag', attrs: { number: String(v), style: 'v', sid: `${r.start.book} ${r.start.chapter}:${v}` }, items: [{ text: String(v), type: 'text' }] },
        { text: `[Placeholder text for ${verseId}. Not Scripture.] `, type: 'text', attrs: { verseId, verseOrgIds: [verseId] } },
      );
    }
    content.push({ name: 'para', type: 'tag', attrs: { style: 'p' }, items });
    const count = r.end.verse - r.start.verse + 1;
    return Promise.resolve({
      data: {
        id: passageId,
        bibleId,
        orgId: passageId,
        reference: `${r.start.book} ${r.start.chapter}:${r.start.verse}${count > 1 ? `-${r.end.verse}` : ''} (fixture)`,
        content,
        verseCount: count,
        copyright: FIXTURE_TRANSLATION.copyright,
      },
      meta: { fumsToken: 'fixture' },
    });
  }
}
