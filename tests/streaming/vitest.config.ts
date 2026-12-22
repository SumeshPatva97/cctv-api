import path from 'node:path';
import { defineConfig } from 'vitest/config';

/**
 * `npm run test:streaming` — the real-gateway suite. Deliberately NOT part of `npm test`:
 * the default config only collects `tests/**\/*.test.ts`, this one only `*.e2e.ts` in this folder.
 *
 * No setup files, no test database, no test environment variables: the suite drives the API as
 * a separate process (scripts/streaming/start-api.ps1) and only talks to it over HTTP.
 */
export default defineConfig({
  root: path.resolve(__dirname, '..', '..'),
  test: {
    environment: 'node',
    include: ['tests/streaming/**/*.e2e.ts'],
    // One gateway, one fake camera, one API: strictly one test at a time, in file order.
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    sequence: { concurrent: false, shuffle: false },
    // The tests build on each other (cameras registered in one are watched in the next).
    bail: 1,
    retry: 0,
    testTimeout: 60_000,
    hookTimeout: 720_000,
    teardownTimeout: 180_000,
    reporters: ['verbose'],
  },
});
