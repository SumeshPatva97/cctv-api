import { defineConfig } from 'vitest/config';

/**
 * Integration tests run against a real PostgreSQL database. Point a run at a different
 * database with TEST_DATABASE_URL (e.g. when two engineers share one machine).
 */
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? 'postgresql://app:app@localhost:5433/cctv_crm_test';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/setup/global-setup.ts'],
    setupFiles: ['tests/setup/setup.ts'],
    // One database → never run test files in parallel.
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    testTimeout: 20_000,
    hookTimeout: 60_000,
    env: {
      NODE_ENV: 'test',
      TEST_DATABASE_URL: testDatabaseUrl,
      DATABASE_URL: testDatabaseUrl,
      PORT: '0',
      APP_ORIGIN: 'http://localhost:5173,http://127.0.0.1:5173',
      AUTH_ACCESS_SECRET: 'test-access-secret-0123456789abcdef0123456789abcdef',
      AUTH_REFRESH_SECRET: 'test-refresh-secret-0123456789abcdef0123456789abcdef',
      COOKIE_SECURE: 'false',
      TRUST_PROXY: 'false',
      LOG_LEVEL: 'silent',
      // 32 zero bytes / 32 0x01 bytes — test-only keys.
      ENCRYPTION_KEY_V1: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      ENCRYPTION_KEY_V2: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
      ENCRYPTION_ACTIVE_KEY_VERSION: '2',
      STREAMING_ENABLED: 'false',
      MEDIAMTX_AUTH_SHARED_SECRET: 'test-mediamtx-shared-secret-0123456789abcdef',
      RATE_LIMIT_LOGIN_MAX: '12',
      REDIS_URL: '',
      // Loading @prisma/client reads a developer's .env into process.env (it never overrides a
      // value that is already set). Pin everything such a file may carry, so a local .env cannot
      // change what the tests see; CI has no .env and gets the same values.
      CAMERA_ALLOWED_CIDRS: '',
      COOKIE_DOMAIN: '',
      WEBRTC_ICE_SERVERS: '',
      MEDIAMTX_CONTROL_URL: 'http://127.0.0.1:9997',
      MEDIAMTX_WEBRTC_PUBLIC_URL: 'http://localhost:8889',
      STREAM_SESSION_TTL_SECONDS: '300',
      CAMERA_HEALTH_INTERVAL_SECONDS: '60',
    },
  },
});
