import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export type { Logger };

/**
 * Structured logger with redaction. We never log request headers, query strings,
 * IP addresses, Scripture payloads or signed URLs; redaction is a second line of defence.
 */
export function createLogger(level: string, pretty = false, destination?: DestinationStream): Logger {
  const options: LoggerOptions = {
    level,
    base: undefined,
    redact: {
      paths: [
        'headers',
        'req.headers',
        'authorization',
        '*.authorization',
        '*["api-key"]',
        'apiKey',
        '*.apiKey',
        'serviceKey',
        '*.serviceKey',
        'key',
        'url',
        '*.url',
        'resourceUrl',
        '*.resourceUrl',
        'payload',
        '*.payload',
      ],
      censor: '[redacted]',
    },
    ...(pretty && !destination ? { transport: { target: 'pino-pretty', options: { colorize: true } } } : {}),
  };
  return destination ? pino(options, destination) : pino(options);
}

export function silentLogger(): Logger {
  return pino({ level: 'silent' });
}
