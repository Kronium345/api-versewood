import { Router } from 'express';
import { z } from 'zod';
import { listStoriesQuery, translationQuery } from '../contracts/v1.js';
import { serviceUnavailable } from '../lib/errors.js';
import { limiter, parseQuery } from '../middleware/core.js';
import type { ScriptureService } from '../modules/scripture/service.js';
import type { StoryService } from '../modules/stories/service.js';

export function healthRouter(readiness: () => Promise<void>): Router {
  const r = Router();
  // Liveness: never touches the DB or the Scripture provider, reveals nothing.
  r.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: { status: 'ok' } });
  });
  // Readiness: DB reachability with a tight timeout; no details exposed.
  r.get('/ready', async (_req, res) => {
    try {
      await Promise.race([
        readiness(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('readiness timeout')), 1500).unref()),
      ]);
    } catch (err) {
      throw serviceUnavailable(err);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: { status: 'ok' } });
  });
  return r;
}

export function storiesRouter(stories: StoryService): Router {
  const r = Router();
  r.get('/', async (req, res) => {
    const q = parseQuery(listStoriesQuery, req);
    const data = await stories.list(q.limit, q.cursor);
    res.setHeader('Cache-Control', 'public, max-age=60');
    res.json({ data });
  });
  r.get('/:storyId', async (req, res) => {
    parseQuery(z.strictObject({}), req);
    const { manifest, etag } = await stories.get(req.params.storyId);
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'public, max-age=300');
    // Express answers 304 only when the client's If-None-Match matches this ETag.
    res.json({ data: manifest });
  });
  return r;
}

export function scriptureRouter(scripture: ScriptureService): Router {
  const r = Router();
  r.use(limiter({ windowMs: 60_000, limit: 30 }));
  r.use((_req, res, next) => {
    // Licensed text: clients may only reuse it until the explicit cacheExpiresAt.
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  r.get('/translations', async (req, res) => {
    parseQuery(z.strictObject({}), req);
    res.json({ data: { items: await scripture.listTranslations() } });
  });
  r.get('/passages/:passageId', async (req, res) => {
    const q = parseQuery(translationQuery, req);
    res.json({ data: await scripture.getPassage(req.params.passageId, q.translation) });
  });
  // Feature-gated: returns 503 until audio rights and provider formats are verified.
  r.get('/audio/:chapterId', () => scripture.getAudio());
  return r;
}
