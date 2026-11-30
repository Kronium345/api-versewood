/**
 * Writes the v1 contract as JSON Schema plus example response fixtures for the mobile repo:
 *   contracts/v1.schema.json
 *   contracts/fixtures/*.json
 * Examples are produced by the real app in fixtures mode, so they always match the code.
 *   npm run contracts:export
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import request from 'supertest';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { buildDependencies } from '../src/bootstrap.js';
import { loadConfig } from '../src/config/env.js';
import * as c from '../src/contracts/v1.js';
import { silentLogger } from '../src/lib/logger.js';

const out = path.resolve('contracts');
await mkdir(path.join(out, 'fixtures'), { recursive: true });

const defs = {
  Mode: c.modeSchema,
  Asset: c.assetSchema,
  Layer: c.layerSchema,
  Hotspot: c.hotspotSchema,
  SceneVariant: c.sceneVariantSchema,
  Scene: c.sceneSchema,
  StorySummary: c.storySummarySchema,
  StoryManifest: c.storyManifestSchema,
  Translation: c.translationSchema,
  ScripturePassage: c.scripturePassageSchema,
  ScriptureAudio: c.scriptureAudioSchema,
  ErrorEnvelope: c.errorEnvelopeSchema,
  HealthResponse: c.dataEnvelope(c.healthSchema),
  StoryListResponse: c.dataEnvelope(c.storyListSchema),
  StoryManifestResponse: c.dataEnvelope(c.storyManifestSchema),
  TranslationListResponse: c.dataEnvelope(c.translationListSchema),
  ScripturePassageResponse: c.dataEnvelope(c.scripturePassageSchema),
  AccountProgress: c.accountProgressSchema,
  AccountLibrary: c.accountLibrarySchema,
  AccountLibraryResponse: c.dataEnvelope(c.accountLibrarySchema),
  ProgressRequest: c.progressBody,
};

const schemas: Record<string, unknown> = {};
for (const [name, schema] of Object.entries(defs)) {
  // Cross-field rules (refinements) are not expressible in JSON Schema; they're
  // documented in src/contracts/v1.ts and enforced server-side.
  schemas[name] = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'output' });
}
const doc = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'Versewood API contract',
  contractVersion: c.CONTRACT_VERSION,
  schemaVersion: c.SCHEMA_VERSION,
  description:
    'Generated from src/contracts/v1.ts. Success: {"data": ...}; error: {"error": {code, message, requestId}}. Cross-field rules (asset/layer references, rectangles within 0..1, mode consistency, caption ordering) are enforced server-side; see src/contracts/v1.ts.',
  $defs: schemas,
};
await writeFile(path.join(out, 'v1.schema.json'), JSON.stringify(doc, null, 2) + '\n');

const config = loadConfig({ NODE_ENV: 'development', DATA_MODE: 'fixtures', PORT: '3000', LOG_LEVEL: 'silent' });
const app = createApp(await buildDependencies(config, silentLogger()));
const examples: [string, string][] = [
  ['health', '/health'],
  ['story-list', '/v1/stories?limit=20'],
  ['story-manifest', '/v1/stories/peace-in-the-storm'],
  ['translations', '/v1/scripture/translations'],
  ['scripture-passage', '/v1/scripture/passages/MRK.4.35-MRK.4.41?translation=BSB'],
  ['error-not-found', '/v1/stories/does-not-exist'],
  ['error-bad-request', '/v1/stories?limit=0'],
  ['error-audio-unavailable', '/v1/scripture/audio/MRK.4'],
];
for (const [name, url] of examples) {
  const res = await request(app).get(url);
  const body = res.body as { error?: { requestId: string } };
  if (body.error) body.error.requestId = '00000000-0000-4000-8000-000000000000';
  await writeFile(
    path.join(out, 'fixtures', `${name}.json`),
    JSON.stringify({ request: `GET ${url}`, status: res.status, body }, null, 2) + '\n',
  );
}
console.log(`wrote contracts/v1.schema.json and ${examples.length} fixtures`);
