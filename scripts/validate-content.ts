/**
 * Offline validation of story content directories (no network, no credentials).
 *   npm run content:validate                      # all content/stories/<id>/<version>
 *   npm run content:validate -- path/to/story/v2  # one directory
 */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { CONTENT_ROOT } from '../src/bootstrap.js';
import { ContentError, loadStorySource } from '../src/modules/stories/content-source.js';

async function dirs(): Promise<string[]> {
  const args = process.argv.slice(2);
  if (args.length) return args.map((a) => path.resolve(a));
  const out: string[] = [];
  for (const s of await readdir(CONTENT_ROOT, { withFileTypes: true })) {
    if (!s.isDirectory()) continue;
    for (const v of await readdir(path.join(CONTENT_ROOT, s.name), { withFileTypes: true })) {
      if (v.isDirectory()) out.push(path.join(CONTENT_ROOT, s.name, v.name));
    }
  }
  return out;
}

let failed = 0;
for (const dir of await dirs()) {
  try {
    const built = await loadStorySource(dir, ({ storyId, contentVersion, sha256, ext }) =>
      `https://assets.invalid/stories/${storyId}/${contentVersion}/${sha256}.${ext}`,
    );
    const placeholders = Object.entries(built.rights).filter(([, r]) => r.licenseType.startsWith('placeholder'));
    const drafts = built.manifest.scenes.filter((s) => Object.values(s.variants).some((v) => v.text.includes('DRAFT')));
    console.log(`OK   ${path.relative(process.cwd(), dir)}  (${built.manifest.id} v${built.manifest.contentVersion}, ${built.assets.length} assets, ${built.manifest.scenes.length} scenes)`);
    if (placeholders.length) console.log(`     warning: ${placeholders.length} placeholder asset(s); cannot be rights-approved for publishing`);
    if (drafts.length) console.log(`     warning: ${drafts.length} scene(s) contain DRAFT text awaiting editorial/theological review`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${path.relative(process.cwd(), dir)}\n${err instanceof ContentError ? err.message : String(err)}`);
  }
}
process.exit(failed ? 1 : 0);
