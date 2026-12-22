import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env';

const key = () => randomBytes(32).toString('base64');
const secret = () => randomBytes(48).toString('base64url');

function devEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'development',
    APP_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgresql://app:app@localhost:5433/cctv_crm',
    AUTH_ACCESS_SECRET: 'dev-access-secret-0123456789',
    AUTH_REFRESH_SECRET: 'dev-refresh-secret-0123456789',
    ENCRYPTION_KEY_V1: key(),
    ...overrides,
  } as NodeJS.ProcessEnv;
}

function prodEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return devEnv({
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.com',
    AUTH_ACCESS_SECRET: secret(),
    AUTH_REFRESH_SECRET: secret(),
    COOKIE_SECURE: 'true',
    TRUST_PROXY: '1',
    ...overrides,
  });
}

function problemsOf(env: NodeJS.ProcessEnv): string[] {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  return [];
}

describe('loadConfig', () => {
  it('applies defaults for everything optional', () => {
    const config = loadConfig(devEnv());
    expect(config).toMatchObject({
      NODE_ENV: 'development',
      PORT: 4000,
      APP_ORIGIN: ['http://localhost:5173'],
      COOKIE_SECURE: false,
      TRUST_PROXY: false,
      LOG_LEVEL: 'info',
      STREAMING_ENABLED: false,
      MEDIAMTX_CONTROL_URL: 'http://127.0.0.1:9997',
      MEDIAMTX_WEBRTC_PUBLIC_URL: 'http://localhost:8889',
      STREAM_SESSION_TTL_SECONDS: 300,
      CAMERA_ALLOWED_CIDRS: [],
      CAMERA_HEALTH_INTERVAL_SECONDS: 60,
      WEBRTC_ICE_SERVERS: [],
      ENCRYPTION_ACTIVE_KEY_VERSION: 1,
      isProduction: false,
      isTest: false,
    });
    expect(config.REDIS_URL).toBeUndefined();
    expect(config.COOKIE_DOMAIN).toBeUndefined();
    expect(config.MEDIAMTX_AUTH_SHARED_SECRET).toBeUndefined();
    expect(config.ENCRYPTION_KEYS.get(1)).toHaveLength(32);
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('parses lists, JSON and flags', () => {
    const config = loadConfig(
      devEnv({
        PORT: '8080',
        APP_ORIGIN: 'https://app.example.com, http://localhost:5173',
        REDIS_URL: 'redis://localhost:6379',
        COOKIE_DOMAIN: 'example.com',
        COOKIE_SECURE: 'true',
        STREAMING_ENABLED: 'true',
        MEDIAMTX_AUTH_SHARED_SECRET: 'shared-secret-value',
        STREAM_SESSION_TTL_SECONDS: '120',
        CAMERA_ALLOWED_CIDRS: '192.168.0.0/16, 10.0.0.0/8,fd00::/8',
        WEBRTC_ICE_SERVERS:
          '[{"urls":["stun:stun.example.com:3478"]},{"urls":["turn:turn.example.com"],"username":"u","credential":"c"}]',
      }),
    );
    expect(config.PORT).toBe(8080);
    expect(config.APP_ORIGIN).toEqual(['https://app.example.com', 'http://localhost:5173']);
    expect(config.REDIS_URL).toBe('redis://localhost:6379');
    expect(config.COOKIE_DOMAIN).toBe('example.com');
    expect(config.COOKIE_SECURE).toBe(true);
    expect(config.STREAMING_ENABLED).toBe(true);
    expect(config.STREAM_SESSION_TTL_SECONDS).toBe(120);
    expect(config.CAMERA_ALLOWED_CIDRS).toEqual(['192.168.0.0/16', '10.0.0.0/8', 'fd00::/8']);
    expect(config.WEBRTC_ICE_SERVERS).toEqual([
      { urls: ['stun:stun.example.com:3478'] },
      { urls: ['turn:turn.example.com'], username: 'u', credential: 'c' },
    ]);
  });

  it('treats empty strings as "not set"', () => {
    const config = loadConfig(
      devEnv({ REDIS_URL: '', COOKIE_DOMAIN: '  ', PORT: '', LOG_LEVEL: '', WEBRTC_ICE_SERVERS: '' }),
    );
    expect(config).toMatchObject({ PORT: 4000, LOG_LEVEL: 'info', WEBRTC_ICE_SERVERS: [] });
    expect(config.REDIS_URL).toBeUndefined();
    expect(config.COOKIE_DOMAIN).toBeUndefined();
  });

  it('interprets TRUST_PROXY safely', () => {
    expect(loadConfig(devEnv({ TRUST_PROXY: 'false' })).TRUST_PROXY).toBe(false);
    expect(loadConfig(devEnv({ TRUST_PROXY: '2' })).TRUST_PROXY).toBe(2);
    expect(loadConfig(devEnv({ TRUST_PROXY: 'loopback, 10.0.0.0/8' })).TRUST_PROXY).toBe(
      'loopback, 10.0.0.0/8',
    );
    // "true" would trust arbitrary X-Forwarded-For chains; it is narrowed to a single hop.
    expect(loadConfig(devEnv({ TRUST_PROXY: 'true' })).TRUST_PROXY).toBe(1);
  });

  it('reports every missing or malformed variable at once', () => {
    const problems = problemsOf({ NODE_ENV: 'development' } as NodeJS.ProcessEnv);
    for (const name of [
      'APP_ORIGIN',
      'DATABASE_URL',
      'AUTH_ACCESS_SECRET',
      'AUTH_REFRESH_SECRET',
      'ENCRYPTION_KEY_V1',
    ]) {
      expect(
        problems.some((problem) => problem.startsWith(`${name}:`)),
        name,
      ).toBe(true);
    }
  });

  it.each([
    ['APP_ORIGIN', 'http://localhost:5173/app', /not an exact origin/],
    ['APP_ORIGIN', '*', /not an exact origin/],
    ['APP_ORIGIN', 'https://*.example.com', /not an exact origin/],
    ['DATABASE_URL', 'mysql://localhost/db', /postgresql/],
    ['REDIS_URL', 'http://localhost:6379', /redis/],
    ['PORT', '70000', /65535/],
    ['LOG_LEVEL', 'verbose', /Invalid enum value/],
    ['COOKIE_SECURE', 'yes', /Invalid enum value/],
    ['STREAM_SESSION_TTL_SECONDS', '5', /30/],
    ['CAMERA_ALLOWED_CIDRS', '192.168.0.0/33', /not a valid CIDR/],
    ['CAMERA_ALLOWED_CIDRS', 'cameras.local', /not a valid CIDR/],
    ['WEBRTC_ICE_SERVERS', '{not json', /JSON array/],
    ['WEBRTC_ICE_SERVERS', '[{"url":"stun:x"}]', /JSON array of/],
    ['MEDIAMTX_CONTROL_URL', 'not a url', /Invalid url/],
    ['AUTH_ACCESS_SECRET', 'short', /at least 16/],
    ['ENCRYPTION_KEY_V1', 'dG9vLXNob3J0', /32 bytes/],
    ['ENCRYPTION_KEY_V1', 'not base64 at all !!!', /32 bytes/],
  ])('rejects %s=%s', (name, value, message) => {
    const problems = problemsOf(devEnv({ [name]: value }));
    expect(problems.join('\n')).toMatch(message);
    expect(problems.some((problem) => problem.startsWith(`${name}`))).toBe(true);
  });

  it('requires different access and refresh secrets', () => {
    const same = 'one-secret-used-twice-0123456789';
    expect(problemsOf(devEnv({ AUTH_ACCESS_SECRET: same, AUTH_REFRESH_SECRET: same })).join()).toMatch(
      /must differ/,
    );
  });

  it('requires the MediaMTX shared secret when streaming is enabled', () => {
    expect(problemsOf(devEnv({ STREAMING_ENABLED: 'true' })).join()).toMatch(
      /MEDIAMTX_AUTH_SHARED_SECRET: required/,
    );
    expect(problemsOf(devEnv({ STREAMING_ENABLED: 'false' }))).toEqual([]);
  });
});

describe('encryption keys', () => {
  it('collects versioned keys and defaults the active version to the highest', () => {
    const config = loadConfig(devEnv({ ENCRYPTION_KEY_V2: key(), ENCRYPTION_KEY_V7: key() }));
    expect([...config.ENCRYPTION_KEYS.keys()].sort()).toEqual([1, 2, 7]);
    expect(config.ENCRYPTION_ACTIVE_KEY_VERSION).toBe(7);
  });

  it('honours ENCRYPTION_ACTIVE_KEY_VERSION and rejects a version without a key', () => {
    const env = devEnv({ ENCRYPTION_KEY_V2: key(), ENCRYPTION_ACTIVE_KEY_VERSION: '1' });
    expect(loadConfig(env).ENCRYPTION_ACTIVE_KEY_VERSION).toBe(1);
    expect(problemsOf(devEnv({ ENCRYPTION_ACTIVE_KEY_VERSION: '3' })).join()).toMatch(
      /ENCRYPTION_KEY_V3 is not defined/,
    );
  });
});

describe('production safety', () => {
  it('boots with real secrets, secure cookies and https origins', () => {
    const config = loadConfig(prodEnv());
    expect(config.isProduction).toBe(true);
    expect(config.COOKIE_SECURE).toBe(true);
  });

  it.each([
    [
      'a placeholder access secret',
      { AUTH_ACCESS_SECRET: 'replace-with-secret-manager-value-access' },
      /AUTH_ACCESS_SECRET: looks like a placeholder/,
    ],
    [
      'a "changeme" refresh secret',
      { AUTH_REFRESH_SECRET: 'changeme-changeme-changeme-changeme-1234' },
      /AUTH_REFRESH_SECRET: looks like a placeholder/,
    ],
    [
      'a short access secret',
      { AUTH_ACCESS_SECRET: 'only-twenty-chars-xx' },
      /AUTH_ACCESS_SECRET: must be at least 32 characters/,
    ],
    [
      'a short refresh secret',
      { AUTH_REFRESH_SECRET: 'x'.repeat(31) },
      /AUTH_REFRESH_SECRET: must be at least 32 characters/,
    ],
    ['COOKIE_SECURE=false', { COOKIE_SECURE: 'false' }, /COOKIE_SECURE: must be true in production/],
    ['an unset COOKIE_SECURE', { COOKIE_SECURE: undefined }, /COOKIE_SECURE: must be true in production/],
    [
      'the all-zero sample encryption key',
      { ENCRYPTION_KEY_V1: Buffer.alloc(32).toString('base64') },
      /ENCRYPTION_KEY_V1: placeholder\/weak key/,
    ],
    [
      'text used as the encryption key',
      { ENCRYPTION_KEY_V1: Buffer.from('0123456789abcdef0123456789abcdef').toString('base64') },
      /ENCRYPTION_KEY_V1: placeholder\/weak key/,
    ],
    [
      'a passphrase used as the encryption key',
      { ENCRYPTION_KEY_V1: Buffer.from('Correct horse battery staple 42!').toString('base64') },
      /ENCRYPTION_KEY_V1: placeholder\/weak key/,
    ],
    [
      'a short repeating pattern as the encryption key',
      { ENCRYPTION_KEY_V1: Buffer.from('deadbeef'.repeat(8), 'hex').toString('base64') },
      /ENCRYPTION_KEY_V1: placeholder\/weak key/,
    ],
    [
      'a weak key in a later key version',
      { ENCRYPTION_KEY_V2: Buffer.alloc(32, 0xff).toString('base64') },
      /ENCRYPTION_KEY_V2: placeholder\/weak key/,
    ],
    ['a plain-http origin', { APP_ORIGIN: 'http://app.example.com' }, /APP_ORIGIN: .* must use https/],
    [
      'a placeholder MediaMTX secret when streaming is on',
      {
        STREAMING_ENABLED: 'true',
        MEDIAMTX_AUTH_SHARED_SECRET: 'replace-with-secret-manager-value-mediamtx',
      },
      /MEDIAMTX_AUTH_SHARED_SECRET: looks like a placeholder/,
    ],
  ])('refuses to boot with %s', (_label, overrides, message) => {
    expect(() => loadConfig(prodEnv(overrides))).toThrow(ConfigError);
    expect(problemsOf(prodEnv(overrides)).join('\n')).toMatch(message);
  });

  it('refuses to boot until TRUST_PROXY is decided', () => {
    for (const value of [undefined, '', '  ']) {
      expect(problemsOf(prodEnv({ TRUST_PROXY: value })).join('\n')).toMatch(
        /TRUST_PROXY: must be set explicitly/,
      );
    }
    expect(loadConfig(prodEnv({ TRUST_PROXY: 'false' })).TRUST_PROXY).toBe(false);
    expect(loadConfig(devEnv({ TRUST_PROXY: undefined })).TRUST_PROXY).toBe(false);
  });

  it('refuses to boot with the values of .env.example', () => {
    const problems = problemsOf(
      prodEnv({
        AUTH_ACCESS_SECRET: 'replace-with-secret-manager-value-access',
        AUTH_REFRESH_SECRET: 'replace-with-secret-manager-value-refresh',
        ENCRYPTION_KEY_V1: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        COOKIE_SECURE: 'false',
        APP_ORIGIN: 'http://localhost:5173',
      }),
    );
    expect(problems).toHaveLength(5);
  });

  it('accepts generated encryption keys', () => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      expect(() => loadConfig(prodEnv({ ENCRYPTION_KEY_V1: key() }))).not.toThrow();
    }
  });

  it('the same weak settings are tolerated outside production', () => {
    expect(() =>
      loadConfig(devEnv({ ENCRYPTION_KEY_V1: Buffer.alloc(32).toString('base64'), COOKIE_SECURE: 'false' })),
    ).not.toThrow();
  });
});
