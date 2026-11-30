/**
 * Generates solid-colour placeholder PNGs for local fixture stories.
 * Placeholders only — real artwork requires licence and review before publishing.
 *   npx tsx scripts/generate-fixture-assets.ts
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export function solidPng(width: number, height: number, rgba: [number, number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) Buffer.from(rgba).copy(row, 1 + x * 4);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function main(): Promise<void> {
  const dir = path.resolve('content/stories/peace-in-the-storm/v1/assets');
  const palette: Record<string, [number, number, number, number]> = {
    cover: [40, 70, 120, 255],
    sky: [120, 160, 210, 255],
    'storm-sky': [60, 65, 85, 255],
    sea: [30, 90, 140, 255],
    'storm-sea': [20, 45, 70, 255],
    boat: [120, 80, 40, 255],
    figures: [220, 190, 150, 230],
    foreground: [200, 220, 240, 140],
  };

  const files: [string, string, number, number][] = [['cover.png', 'cover', 512, 512]];
  const scenes: Record<string, [string, string]> = {
    crossing: ['sky', 'sea'],
    storm: ['storm-sky', 'storm-sea'],
    wake: ['storm-sky', 'storm-sea'],
    calm: ['sky', 'sea'],
  };
  // Each file must be byte-unique: storage is content-addressed (sha256 paths).
  const tint: Record<string, number> = {};
  Object.keys(scenes).forEach((scene, i) => (tint[scene] = i * 9));
  for (const [scene, [sky, sea]] of Object.entries(scenes)) {
    files.push([`${scene}-sky.png`, sky, 64, 36], [`${scene}-sea.png`, sea, 64, 16]);
    files.push([`${scene}-boat.png`, 'boat', 32, 16], [`${scene}-figures.png`, 'figures', 24, 16]);
    files.push([`${scene}-foreground.png`, 'foreground', 64, 8]);
  }

  await mkdir(dir, { recursive: true });
  for (const [name, color, w, h] of files) {
    const [r, g, b, a] = palette[color]!;
    const t = tint[name.split('-')[0]!] ?? 0;
    await writeFile(path.join(dir, name), solidPng(w, h, [Math.min(255, r + t), g, b, a]));
  }
  console.log(`wrote ${files.length} placeholder PNGs to ${dir}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
