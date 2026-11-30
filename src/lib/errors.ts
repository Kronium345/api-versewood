import type { ErrorCode } from '../contracts/v1.js';

/** An error whose code, status and message are safe to return to clients. */
export class AppError extends Error {
  override name = 'AppError';
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    readonly publicMessage: string,
    readonly options: { retryAfterSeconds?: number; cause?: unknown } = {},
  ) {
    super(publicMessage, { cause: options.cause });
  }
}

export const badRequest = (message = 'The request was invalid.') => new AppError(400, 'BAD_REQUEST', message);
export const notFound = (message = 'Not found.') => new AppError(404, 'NOT_FOUND', message);
export const rateLimited = (retryAfterSeconds?: number) =>
  new AppError(429, 'RATE_LIMITED', 'Too many requests. Please try again shortly.', { retryAfterSeconds });
export const quotaExceeded = (retryAfterSeconds?: number) =>
  new AppError(429, 'QUOTA_EXCEEDED', 'Scripture is temporarily unavailable. Please try again later.', {
    retryAfterSeconds,
  });
export const upstreamError = (cause?: unknown) =>
  new AppError(502, 'UPSTREAM_ERROR', 'Scripture could not be loaded right now.', { cause });
export const scriptureUnavailable = (cause?: unknown) =>
  new AppError(503, 'SCRIPTURE_UNAVAILABLE', 'Scripture is not available right now. Stories still work.', { cause });
export const audioUnavailable = () =>
  new AppError(503, 'AUDIO_UNAVAILABLE', 'Scripture audio is not available.');
export const serviceUnavailable = (cause?: unknown) =>
  new AppError(503, 'SERVICE_UNAVAILABLE', 'The service is temporarily unavailable.', { cause });

/** Internal failure from the upstream provider (not shown to clients). */
export class UpstreamFailure extends Error {
  override name = 'UpstreamFailure';
  constructor(
    message: string,
    readonly kind: 'timeout' | 'network' | 'status' | 'invalid' | 'too-large',
    readonly status?: number,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
  get transient(): boolean {
    return this.kind === 'timeout' || this.kind === 'network' || (this.kind === 'status' && (this.status ?? 0) >= 500);
  }
}
