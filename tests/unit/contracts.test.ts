import { describe, expect, it } from 'vitest';
import { manifestPassageIds, storyManifestSchema, storySummarySchema, summaryOf, type StoryManifest } from '../../src/contracts/v1.js';
import { fixtureStory } from '../helpers.js';

const base = (await fixtureStory()).manifest;

function mutate(fn: (m: StoryManifest & Record<string, unknown>) => void): unknown {
  const m = structuredClone(base) as StoryManifest & Record<string, unknown>;
  fn(m);
  return m;
}

function errors(m: unknown): string[] {
  const r = storyManifestSchema.safeParse(m);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
}

describe('story manifest contract', () => {
  it('accepts the peace-in-the-storm fixture', () => {
    expect(errors(base)).toEqual([]);
    expect(base.scenes).toHaveLength(4);
    expect(base.modes).toEqual(['explore']);
    expect(storySummarySchema.safeParse(summaryOf(base)).success).toBe(true);
    expect(manifestPassageIds(base)).toContain('MRK.4.37');
  });

  const cases: [string, (m: StoryManifest & Record<string, unknown>) => void, RegExp][] = [
    ['unsupported schema version', (m) => void ((m as Record<string, unknown>).schemaVersion = 2), /schemaVersion/],
    ['unknown top-level field', (m) => void (m.script = 'alert(1)'), /Unrecognized key/],
    ['layer outside scene', (m) => void (m.scenes[0]!.layers[0]!.x = 0.5), /exceeds scene bounds/],
    ['negative rect', (m) => void (m.scenes[0]!.layers[0]!.y = -0.1), /layers\.0\.y/],
    ['unknown layer asset', (m) => void (m.scenes[0]!.layers[0]!.assetId = 'nope'), /unknown asset nope/],
    ['duplicate layer ids', (m) => void (m.scenes[0]!.layers[1]!.id = m.scenes[0]!.layers[0]!.id), /duplicate layer id/],
    ['duplicate scene ids', (m) => void (m.scenes[1]!.id = m.scenes[0]!.id), /duplicate scene id/],
    ['duplicate asset ids', (m) => void m.assets.push(structuredClone(m.assets[1]!)), /duplicate asset id/],
    [
      'play-animation unknown layer',
      (m) => void (m.scenes[0]!.hotspots[0]!.action = { type: 'play-animation', layerId: 'ghost' }),
      /unknown layer ghost/,
    ],
    [
      'play-audio non-audio asset',
      (m) => void (m.scenes[0]!.hotspots[0]!.action = { type: 'play-audio', assetId: 'cover' }),
      /must be audio/,
    ],
    ['url action not allowed', (m) => void ((m.scenes[0]!.hotspots[0] as Record<string, unknown>).action = { type: 'open-url', url: 'https://x' }), /action/],
    ['markup in text', (m) => void (m.scenes[0]!.variants.explore!.text = '<script>x</script>'), /markup/],
    ['missing variant for mode', (m) => void delete m.scenes[0]!.variants.explore, /missing variant/],
    ['variant for unoffered mode', (m) => void (m.scenes[0]!.variants.reflect = { text: 'x' }), /not offered/],
    ['empty modes', (m) => void (m.modes = []), /modes/],
    ['empty scenes', (m) => void (m.scenes = []), /scenes/],
    ['bad sha256', (m) => void (m.assets[1]!.sha256 = 'ABC'), /sha-256/],
    ['zero bytes', (m) => void (m.assets[1]!.bytes = 0), /bytes/],
    ['wrong mime for kind', (m) => void (m.assets[1]!.mime = 'text/html'), /not allowed/],
    ['javascript url', (m) => void (m.assets[1]!.url = 'javascript:alert(1)'), /url/],
    ['cover not in assets', (m) => void (m.coverAsset = { ...m.coverAsset, id: 'other-cover' }), /cover asset/],
    ['scene passage outside story', (m) => void (m.scenes[0]!.passageIds = ['MRK.5.1']), /outside the story passages/],
    ['invalid passage id', (m) => void (m.passageIds = ['MRK 4:35']), /USFM/],
    ['self related', (m) => void (m.relatedStoryIds = [m.id]), /itself/],
    ['uppercase slug', (m) => void (m.id = 'Peace'), /slug/],
    ['questions for unoffered mode', (m) => void (m.reflectionQuestions.reflect = ['Why?']), /not offered/],
    ['empty question list', (m) => void (m.reflectionQuestions.explore = []), /reflectionQuestions/],
    ['captions without narration', (m) => void (m.scenes[0]!.variants.explore!.captions = [{ startMs: 0, endMs: 10, text: 'a' }]), /require narration/],
  ];

  it.each(cases)('rejects %s', (_name, fn, pattern) => {
    expect(errors(mutate(fn)).join('\n')).toMatch(pattern);
  });

  it('validates caption timing order', () => {
    const m = mutate((m) => {
      m.assets.push({ ...m.assets[1]!, id: 'narration', kind: 'audio', mime: 'audio/mpeg', url: 'http://localhost:3000/n.mp3' });
      m.scenes[0]!.variants.explore!.narrationAssetId = 'narration';
      m.scenes[0]!.variants.explore!.captions = [
        { startMs: 0, endMs: 1000, text: 'a' },
        { startMs: 900, endMs: 1500, text: 'b' },
        { startMs: 2000, endMs: 1900, text: 'c' },
      ];
    });
    const e = errors(m).join('\n');
    expect(e).toMatch(/ordered and non-overlapping/);
    expect(e).toMatch(/endMs must be after startMs/);
  });
});
