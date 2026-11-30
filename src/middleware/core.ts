import { randomUUID } from 'node:crypto';
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { AppError, notFound, rateLimited } from '../lib/errors.js';
import type { Logger } from '../lib/logger.js';

declare module 'express-serve-static-core' {
  interface Locals {
    requestId: string;
    routeBase?: string;
  }
}

/** Always server-generated; client-supplied ids are not trusted or echoed. */
export const requestId: RequestHandler = (_req, res, next) => {
  const id = randomUUID();
  res.locals.requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
};

/** Minimal access log: no query strings, headers, IPs or bodies. */
export function accessLog(log: Logger): RequestHandler {
  return (req, res, next) => {
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      const route = (req.route as { path?: string } | undefined)?.path;
      log.info(
        { requestId: res.locals.requestId, method: req.method, route: route ? `${res.locals.routeBase ?? ''}${route}` : 'unmatched', status: res.statusCode, ms: Math.round(ms) },
        'request',
      );
    });
    next();
  };
}

export function sendError(res: Response, err: AppError): void {
  if (err.options.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(err.options.retryAfterSeconds));
  res.setHeader('Cache-Control', 'no-store');
  res.status(err.status).json({
    error: { code: err.code, message: err.publicMessage, requestId: res.locals.requestId ?? 'unknown' },
  });
}

// Only our own error classes carry messages we control; anything else may embed
// secrets or upstream payloads, so we log just its class name.
const SAFE_CAUSES = new Set(['UpstreamFailure', 'NormalizationError', 'RepositoryError', 'ConfigError']);
function describeCause(cause: unknown): { cause?: string; reason?: string } {
  if (!(cause instanceof Error)) return {};
  return SAFE_CAUSES.has(cause.name) ? { cause: cause.name, reason: cause.message } : { cause: cause.name };
}

export function errorHandler(log: Logger): ErrorRequestHandler {
  return (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof AppError) {
      if (err.status >= 500) {
        log.warn({ requestId: res.locals.requestId, code: err.code, ...describeCause(err.options.cause) }, 'request failed');
      }
      sendError(res, err);
      return;
    }
    if (err instanceof z.ZodError) {
      sendError(res, new AppError(400, 'BAD_REQUEST', 'The request was invalid.'));
      return;
    }
    const type = (err as { type?: string }).type;
    if (type === 'entity.too.large') {
      sendError(res, new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large.'));
      return;
    }
    if (type === 'entity.parse.failed' || (err as { status?: number }).status === 400) {
      sendError(res, new AppError(400, 'BAD_REQUEST', 'The request was invalid.'));
      return;
    }
    const e = err as Error;
    log.error({ requestId: res.locals.requestId, ...describeCause(e) }, 'unhandled error');
    sendError(res, new AppError(500, 'INTERNAL_ERROR', 'Something went wrong.'));
  };
}

export const notFoundHandler: RequestHandler = (_req, _res, next) => next(notFound());

export function parseQuery<T extends z.ZodType>(schema: T, req: Request): z.infer<T> {
  const r = schema.safeParse(req.query);
  if (!r.success) throw new AppError(400, 'BAD_REQUEST', 'The request was invalid.');
  return r.data;
}

export function limiter(opts: { windowMs: number; limit: number }): RequestHandler {
  return rateLimit({
    windowMs: opts.windowMs,
    limit: opts.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    // In-memory store: per-instance. Use a shared store before running multiple replicas.
    handler: (req, _res, next) => {
      const reset = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
      const retry = reset ? Math.max(1, Math.ceil((reset.getTime() - Date.now()) / 1000)) : Math.ceil(opts.windowMs / 1000);
      next(rateLimited(retry));
    },
  });
}

/** Explicit allowlist CORS for browser clients only; native apps don't need it. */
export function corsAllowlist(origins: string[]): RequestHandler {
  const allowed = new Set(origins);
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Expose-Headers', 'ETag, Retry-After, X-Request-Id');
      if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'If-None-Match');
        res.setHeader('Access-Control-Max-Age', '600');
        res.status(204).end();
        return;
      }
    }
    res.vary('Origin');
    next();
  };
}
