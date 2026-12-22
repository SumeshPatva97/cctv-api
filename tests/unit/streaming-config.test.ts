import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env';

/**
 * Production rules for the streaming settings: the camera allowlist decides where the media
 * gateway opens RTSP connections (with stored camera credentials), and the public gateway URL
 * is where browsers send their stream token.
 */

const secret = () => randomBytes(48).toString('base64url');

function env(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.com',
    DATABASE_URL: 'postgresql://app:app@localhost:5433/cctv_crm',
    AUTH_ACCESS_SECRET: secret(),
    AUTH_REFRESH_SECRET: secret(),
    COOKIE_SECURE: 'true',
    TRUST_PROXY: '1',
    ENCRYPTION_KEY_V1: randomBytes(32).toString('base64'),
    STREAMING_ENABLED: 'true',
    MEDIAMTX_AUTH_SHARED_SECRET: secret(),
    MEDIAMTX_CONTROL_URL: 'http://mediamtx:9997',
    MEDIAMTX_WEBRTC_PUBLIC_URL: 'https://stream.example.com',
    CAMERA_ALLOWED_CIDRS: '10.20.0.0/16,fd12:3456::/32',
    ...overrides,
  } as NodeJS.ProcessEnv;
}

function problemsOf(environment: NodeJS.ProcessEnv): string[] {
  try {
    loadConfig(environment);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  return [];
}

describe('streaming settings in production', () => {
  it('accepts camera networks and an https gateway URL', () => {
    expect(problemsOf(env({}))).toEqual([]);
  });

  it.each([['0.0.0.0/0'], ['::/0'], ['10.0.0.0/8, 0.0.0.0/0'], ['192.168.0.0/16,::/0']])(
    'refuses the catch-all camera allowlist %s',
    (cidrs) => {
      const problems = problemsOf(env({ CAMERA_ALLOWED_CIDRS: cidrs }));
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatch(/^CAMERA_ALLOWED_CIDRS: ".*\/0" allows every address/);
    },
  );

  it('refuses a catch-all allowlist even while streaming is switched off', () => {
    expect(
      problemsOf(env({ STREAMING_ENABLED: 'false', CAMERA_ALLOWED_CIDRS: '0.0.0.0/0' })).join('\n'),
    ).toMatch(/CAMERA_ALLOWED_CIDRS/);
  });

  it('refuses a plain-http public gateway URL when streaming is enabled', () => {
    for (const url of [
      'http://stream.example.com:8889',
      'http://10.20.0.5:8889',
      'http://localhost.example.com',
    ]) {
      expect(problemsOf(env({ MEDIAMTX_WEBRTC_PUBLIC_URL: url })), url).toEqual([
        'MEDIAMTX_WEBRTC_PUBLIC_URL: must use https in production',
      ]);
    }
    // Loopback is not a network: the default (http://localhost:8889) and its spellings pass.
    for (const url of [undefined, 'http://localhost:8889', 'http://127.0.0.1:8889', 'http://[::1]:8889']) {
      expect(problemsOf(env({ MEDIAMTX_WEBRTC_PUBLIC_URL: url })), String(url)).toEqual([]);
    }
    // With streaming off the URL is never handed to a browser.
    expect(
      problemsOf(
        env({
          STREAMING_ENABLED: 'false',
          MEDIAMTX_AUTH_SHARED_SECRET: undefined,
          MEDIAMTX_WEBRTC_PUBLIC_URL: 'http://stream.example.com:8889',
        }),
      ),
    ).toEqual([]);
  });

  it('development keeps its conveniences: loopback gateway over http and any allowlist', () => {
    expect(
      problemsOf(
        env({
          NODE_ENV: 'development',
          APP_ORIGIN: 'http://localhost:5173',
          COOKIE_SECURE: 'false',
          MEDIAMTX_WEBRTC_PUBLIC_URL: 'http://localhost:8889',
          CAMERA_ALLOWED_CIDRS: '0.0.0.0/0',
        }),
      ),
    ).toEqual([]);
  });
});
