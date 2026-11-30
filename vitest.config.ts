import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['tests/unit/**/*.test.ts'] } },
      { test: { name: 'api', include: ['tests/integration/**/*.test.ts'] } },
      // PGlite compiles a large WASM module; worker threads share memory better than forks
      // on low-memory machines (forks hit V8 "Fatal process out of memory: Zone").
      { test: { name: 'migration', include: ['tests/migration/**/*.test.ts'], pool: 'threads' } },
      {
        test: {
          name: 'db',
          include: ['tests/db/**/*.test.ts'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
