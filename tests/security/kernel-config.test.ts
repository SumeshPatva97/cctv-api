import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config';

/**
 * Security review — production configuration validation (fork A; ids match
 * docs/ops/SECURITY-REVIEW.md). Pure unit tests: no database.
 * See kernel-auth.test.ts for the meaning of `finding(...)`.
 */
const finding = process.env.SECURITY_FINDINGS === '1' ? it : it.skip;

const secret = () => randomBytes(48).toString('base64url');

function prodEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.com',
    DATABASE_URL: 'postgresql://app:app@localhost:5433/cctv_crm_ops_test',
    AUTH_ACCESS_SECRET: secret(),
    AUTH_REFRESH_SECRET: secret(),
    COOKIE_SECURE: 'true',
    TRUST_PROXY: '1',
    ENCRYPTION_KEY_V1: randomBytes(32).toString('base64'),
    ...overrides,
  };
}

describe('controls: production configuration', () => {
  it('TRUST_PROXY=true is clamped to exactly one hop (never "trust every X-Forwarded-For")', () => {
    expect(loadConfig(prodEnv({ TRUST_PROXY: 'true' })).TRUST_PROXY).toBe(1);
    expect(loadConfig(prodEnv({ TRUST_PROXY: '0' })).TRUST_PROXY).toBe(false);
    expect(loadConfig(prodEnv({ TRUST_PROXY: 'loopback, 10.0.0.0/8' })).TRUST_PROXY).toBe(
      'loopback, 10.0.0.0/8',
    );
  });

  it('wildcard, path-carrying and non-http origins are rejected in every environment', () => {
    for (const origin of [
      '*',
      'https://*.example.com',
      'https://app.example.com/',
      'https://app.example.com/x',
      'null',
      'file://x',
    ]) {
      expect(() => loadConfig(prodEnv({ APP_ORIGIN: origin, NODE_ENV: 'development' }))).toThrow(ConfigError);
    }
  });

  it('streaming cannot be enabled in production without a strong MediaMTX shared secret', () => {
    expect(() => loadConfig(prodEnv({ STREAMING_ENABLED: 'true' }))).toThrow(/MEDIAMTX_AUTH_SHARED_SECRET/);
    expect(() =>
      loadConfig(prodEnv({ STREAMING_ENABLED: 'true', MEDIAMTX_AUTH_SHARED_SECRET: 'short-secret' })),
    ).toThrow(/at least 32 characters/);
    expect(() =>
      loadConfig(prodEnv({ STREAMING_ENABLED: 'true', MEDIAMTX_AUTH_SHARED_SECRET: secret() })),
    ).not.toThrow();
  });
});

describe('open findings: production configuration', () => {
  finding('A-09 production refuses to boot when TRUST_PROXY was never decided', () => {
    // Behind the reverse proxy the default (false) makes req.ip the proxy address: the per-IP
    // login limit becomes ONE shared bucket for all users and audit/session rows record the
    // proxy. An explicit value ("false" for a directly exposed API, "1" behind one proxy) should
    // be mandatory in production.
    expect(() => loadConfig(prodEnv({ TRUST_PROXY: undefined }))).toThrow(/TRUST_PROXY/);
  });

  finding('A-11 production rejects low-entropy encryption keys and plain-http public stream URLs', () => {
    // 32 printable ASCII characters are accepted as an AES key today (only a single repeated
    // byte is refused), and the browser-facing WHEP base URL may be http:// in production.
    const boots = (env: NodeJS.ProcessEnv): boolean => {
      try {
        loadConfig(env);
        return true;
      } catch {
        return false;
      }
    };
    const asciiKey = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
    expect({
      asciiKeyBoots: boots(prodEnv({ ENCRYPTION_KEY_V1: asciiKey })),
      httpStreamUrlBoots: boots(
        prodEnv({
          STREAMING_ENABLED: 'true',
          MEDIAMTX_AUTH_SHARED_SECRET: secret(),
          MEDIAMTX_WEBRTC_PUBLIC_URL: 'http://stream.example.com',
        }),
      ),
    }).toEqual({ asciiKeyBoots: false, httpStreamUrlBoots: false });
  });
});
