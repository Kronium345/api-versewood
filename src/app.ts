import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Config } from './config/env.js';
import type { Logger } from './lib/logger.js';
import { accessLog, corsAllowlist, errorHandler, limiter, notFoundHandler, requestId } from './middleware/core.js';
import type { ScriptureService } from './modules/scripture/service.js';
import type { StoryService } from './modules/stories/service.js';
import type { AccountService } from './modules/accounts/service.js';
import { accountRouter, healthRouter, meRouter, scriptureRouter, storiesRouter } from './routes/index.js';

export interface FixtureAsset {
  mime: string;
  data: Buffer;
}

export interface AppDependencies {
  config: Pick<Config, 'corsOrigins' | 'trustProxyHops'>;
  log: Logger;
  stories: StoryService;
  scripture: ScriptureService;
  /** Optional parent accounts; undefined in fixtures mode (routes answer 503). */
  accounts?: AccountService;
  readiness: () => Promise<void>;
  /** Fixtures mode only: object path -> bytes, served under /fixtures/assets. */
  fixtureAssets?: Map<string, FixtureAsset>;
  /** Per-IP request budget for all public routes (per minute). */
  globalRateLimit?: number;
}

/** Builds the Express app. Does not listen; see server.ts. */
export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false); // only explicit ETags (story manifests)
  app.set('trust proxy', deps.config.trustProxyHops); // explicit hop count, 0 = none
  app.set('query parser', 'simple');

  app.use(requestId);
  app.use(accessLog(deps.log));
  app.use(helmet());
  if (deps.config.corsOrigins.length > 0) app.use(corsAllowlist(deps.config.corsOrigins));
  app.use(express.json({ limit: '10kb' }));

  app.use(healthRouter(deps.readiness));
  app.use(limiter({ windowMs: 60_000, limit: deps.globalRateLimit ?? 120 }));

  if (deps.fixtureAssets) {
    const assets = deps.fixtureAssets;
    app.get('/fixtures/assets/{*path}', (req, res, next) => {
      const p = (req.params as { path?: string[] }).path?.join('/') ?? '';
      const a = assets.get(p);
      if (!a) {
        next();
        return;
      }
      res.setHeader('Content-Type', a.mime);
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(a.data);
    });
  }

  const mount = (base: string, router: express.Router) =>
    app.use(base, (_req, res, next) => ((res.locals.routeBase = base), next()), router);
  mount('/v1/stories', storiesRouter(deps.stories));
  mount('/v1/scripture', scriptureRouter(deps.scripture));
  mount('/v1/me', meRouter(deps.accounts));
  mount('/v1/account', accountRouter(deps.accounts));

  app.use(notFoundHandler);
  app.use(errorHandler(deps.log));
  return app;
}
