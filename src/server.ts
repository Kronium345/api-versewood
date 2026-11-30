import { createApp } from './app.js';
import { buildDependencies } from './bootstrap.js';
import { ConfigError, loadConfig } from './config/env.js';
import { createLogger } from './lib/logger.js';

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    // Fail closed. Messages name fields only, never values.
    console.error(err instanceof ConfigError ? err.message : 'Invalid configuration');
    process.exit(1);
  }

  const log = createLogger(config.logLevel, config.nodeEnv === 'development' && process.stdout.isTTY);
  const app = createApp(await buildDependencies(config, log));

  // Listening on this port
  const server = app.listen(config.port, () => {
    log.info({ port: config.port, mode: config.dataMode, env: config.nodeEnv }, 'api-versewood listening');
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 1_000;

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    server.close((err) => {
      if (err) log.error({ errMessage: err.message }, 'error during shutdown');
      process.exit(err ? 1 : 0);
    });
    server.closeIdleConnections();
    setTimeout(() => {
      log.warn('forcing shutdown after timeout');
      server.closeAllConnections();
      process.exit(1);
    }, 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

void main();
