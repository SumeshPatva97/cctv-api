import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env';
import { buildRtspUrl } from '../../src/integrations/streaming/rtsp-url';
import {
  createTargetPolicy,
  type HostResolver,
  type TargetDecision,
} from '../../src/integrations/streaming/target-policy';

/**
 * Independent security review (docs/ops/SECURITY-REVIEW.md) — SSRF allowlist for camera targets
 * (plan doc 08 §2 "Protect against SSRF in camera connection configuration"). No database.
 *
 * Fixed findings (C-03, C-04, C-05) are ordinary regression tests. `finding(...)` tests assert the
 * SECURE behaviour for a finding that is still OPEN and are skipped by default; run them with
 * SECURITY_FINDINGS=1 to see them fail against the current source.
 */
const finding = process.env.SECURITY_FINDINGS === '1' ? it : it.skip;

const PRIVATE = ['10.0.0.0/8', '192.168.0.0/16'];
const CATCH_ALL = ['0.0.0.0/0', '::/0'];

const noDns: HostResolver = () => Promise.reject(new Error('ENOTFOUND'));
const table =
  (answers: Record<string, string[]>): HostResolver =>
  (hostname) => {
    const found = answers[hostname];
    if (!found) return Promise.reject(new Error('ENOTFOUND'));
    return Promise.resolve(found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  };

const allowed = (decision: TargetDecision) => decision.allowed;

describe('camera target policy — encodings an attacker would try', () => {
  const policy = createTargetPolicy({ allowedCidrs: PRIVATE, resolver: noDns });
  const open = createTargetPolicy({ allowedCidrs: CATCH_ALL, resolver: noDns });

  it.each([
    // decimal / hex / octal / short-form IPv4 that getaddrinfo would turn into 127.0.0.1 or 10.x
    '2130706433',
    '0x7f000001',
    '0177.0.0.1',
    '0x7f.0.0.1',
    '127.1',
    '10.1',
    '167772165',
    '010.0.0.5',
    '10.0.0.05',
    // trailing dot, five labels of digits
    '127.0.0.1.',
    '10.0.0.5.',
    '1.2.3.4.5',
    // userinfo, port, path, scheme, query, fragment, percent-escapes smuggled into the host field
    'user@10.0.0.5',
    '10.0.0.5@evil.example',
    '10.0.0.5:554',
    '10.0.0.5/x',
    'rtsp://10.0.0.5',
    '10.0.0.5?x',
    '10.0.0.5#x',
    '10.0.0.5%25',
    '10.0.0.5%00.evil.example',
    // IPv6 with a zone id, unicode digit look-alikes and full-width dots
    'fe80::1%eth0',
    '①②⑦.0.0.1',
    '127。0。0。1',
    'ex ample.com',
    'under_score.example',
    '',
    '   ',
  ])('rejects %j whatever the allowlist says', async (host) => {
    expect(allowed(await policy.check(host))).toBe(false);
    expect(allowed(await open.check(host))).toBe(false);
  });

  it.each([
    '127.0.0.1',
    '127.255.255.254',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:7f00:1',
    '169.254.169.254',
    '::ffff:169.254.169.254',
    '::ffff:a9fe:a9fe',
    '169.254.1.1',
    'fe80::1',
    'fd00:ec2::254',
    '0.0.0.0',
    '0.1.2.3',
    '::',
    '224.0.0.1',
    '239.255.255.250',
    'ff02::1',
    '255.255.255.255',
  ])(
    'loopback / link-local / metadata / multicast %j stays blocked even under a catch-all allowlist',
    async (host) => {
      expect(await open.check(host)).toEqual({ allowed: false, reason: 'not_allowed' });
      expect(allowed(await policy.check(host))).toBe(false);
    },
  );

  it('judges an IPv4-mapped IPv6 literal by its IPv4 address and hands out the IPv4 form', async () => {
    for (const host of ['::ffff:10.0.0.5', '[::ffff:10.0.0.5]', '0:0:0:0:0:ffff:a00:5', '::FFFF:0A00:0005']) {
      expect(await policy.check(host)).toEqual({ allowed: true, address: '10.0.0.5', family: 4 });
    }
    expect(allowed(await policy.check('::ffff:8.8.8.8'))).toBe(false);
  });

  it('allows nothing with an empty allowlist and nothing public with a private one', async () => {
    const closed = createTargetPolicy({ allowedCidrs: [], resolver: noDns });
    for (const host of ['10.0.0.5', '192.168.1.1', '8.8.8.8', '2001:db8::1']) {
      expect(allowed(await closed.check(host))).toBe(false);
    }
    for (const host of [
      '8.8.8.8',
      '172.16.0.1',
      '100.64.0.1',
      '11.0.0.1',
      '192.169.0.1',
      '2001:db8::1',
      'fc00::1',
    ]) {
      expect(await policy.check(host)).toEqual({ allowed: false, reason: 'not_allowed' });
    }
  });
});

describe('camera target policy — DNS', () => {
  it('a name with ONE answer outside the allowlist is rejected as a whole (mixed public/private answers)', async () => {
    const policy = createTargetPolicy({
      allowedCidrs: PRIVATE,
      resolver: table({
        'mixed.example': ['10.0.0.5', '203.0.113.7'],
        'mixed-loopback.example': ['10.0.0.5', '127.0.0.1'],
        'mixed-v6.example': ['10.0.0.5', '::1'],
        'mapped-loopback.example': ['::ffff:127.0.0.1'],
        'metadata.example': ['169.254.169.254'],
        'ok.example': ['10.0.0.5', '192.168.7.7'],
      }),
    });
    for (const host of [
      'mixed.example',
      'mixed-loopback.example',
      'mixed-v6.example',
      'mapped-loopback.example',
      'metadata.example',
    ]) {
      expect(await policy.check(host)).toEqual({ allowed: false, reason: 'not_allowed' });
    }
    expect(await policy.check('OK.Example.')).toEqual({ allowed: true, address: '10.0.0.5', family: 4 });
  });

  it('DNS rebinding: the decision carries the checked IP literal and a changed answer is noticed on the next check', async () => {
    let answer = '10.0.0.5';
    const policy = createTargetPolicy({
      allowedCidrs: PRIVATE,
      resolver: () => Promise.resolve([{ address: answer, family: 4 }]),
    });

    const first = await policy.check('camera.example');
    expect(first).toEqual({ allowed: true, address: '10.0.0.5', family: 4 });
    // What reaches the gateway is built from the checked address — the name never leaves the API,
    // so the gateway cannot resolve it to something else later.
    const url = buildRtspUrl({ address: '10.0.0.5', port: 554, path: '/live', username: 'u', password: 'p' });
    expect(new URL(url).hostname).toBe('10.0.0.5');
    expect(() => buildRtspUrl({ address: 'camera.example', port: 554, path: '/live' })).toThrow(
      /invalid address/,
    );

    answer = '127.0.0.1';
    expect(await policy.check('camera.example')).toEqual({ allowed: false, reason: 'not_allowed' });
    answer = '169.254.169.254';
    expect(await policy.check('camera.example')).toEqual({ allowed: false, reason: 'not_allowed' });
  });

  it('a resolver that never answers cannot hang the request', async () => {
    const policy = createTargetPolicy({
      allowedCidrs: PRIVATE,
      resolver: () => new Promise(() => undefined),
      lookupTimeoutMs: 50,
    });
    const startedAt = Date.now();
    expect(await policy.check('slow.example')).toEqual({ allowed: false, reason: 'unresolvable' });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });
});

describe('RTSP URL builder — nothing entered by an operator can change where the gateway connects', () => {
  it.each([
    { path: '/@evil.example/x', username: null, password: null },
    { path: '/x', username: 'u@evil.example', password: 'p' },
    { path: '/x', username: 'u', password: 'p@evil.example:554/' },
    { path: '/x', username: 'u:p@evil.example', password: null },
    { path: '/x#@evil.example', username: 'u', password: 'p#' },
    { path: '/x?a=b&c=rtsp://evil.example/', username: 'u', password: 'p/..' },
    { path: '/\\\\evil.example\\x', username: 'u\\', password: '\\p' },
    { path: '/%2e%2e/%40evil.example', username: '%40', password: '%3a%40evil.example' },
  ])('host stays 10.0.0.5:554 for %j', (parts) => {
    const url = new URL(buildRtspUrl({ address: '10.0.0.5', port: 554, ...parts }));
    expect(url.protocol).toBe('rtsp:');
    expect(url.hostname).toBe('10.0.0.5');
    expect(url.port).toBe('554');
    expect(url.hash).toBe('');
  });

  it('refuses control characters and whitespace in the path without echoing any value', () => {
    for (const path of ['/a b', '/a\r\nDESCRIBE rtsp://evil/ RTSP/1.0', '/a\tb', '/a\u0000b', 'no-slash']) {
      let message = '';
      try {
        buildRtspUrl({ address: '10.0.0.5', port: 554, path, username: 'u', password: 'super-secret-pw' });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe('cannot build RTSP URL: invalid path');
    }
  });
});

// ─────────────────────────── hardening gaps (operator misconfiguration) ───────────────────────────

const key = () => randomBytes(32).toString('base64');
const secret = () => randomBytes(48).toString('base64url');

function productionEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://app.example.com',
    DATABASE_URL: 'postgresql://app:app@localhost:5433/cctv_crm',
    AUTH_ACCESS_SECRET: secret(),
    AUTH_REFRESH_SECRET: secret(),
    COOKIE_SECURE: 'true',
    TRUST_PROXY: '1',
    ENCRYPTION_KEY_V1: key(),
    STREAMING_ENABLED: 'true',
    MEDIAMTX_AUTH_SHARED_SECRET: secret(),
    MEDIAMTX_CONTROL_URL: 'http://mediamtx:9997',
    MEDIAMTX_WEBRTC_PUBLIC_URL: 'https://stream.example.com',
    CAMERA_ALLOWED_CIDRS: '10.20.0.0/16',
    ...overrides,
  } as NodeJS.ProcessEnv;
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

describe('production configuration of the streaming feature', () => {
  it('control: a sane production streaming configuration boots; a missing or short hook secret does not', () => {
    expect(problemsOf(productionEnv({}))).toEqual([]);
    expect(problemsOf(productionEnv({ MEDIAMTX_AUTH_SHARED_SECRET: '' })).join('\n')).toMatch(
      /MEDIAMTX_AUTH_SHARED_SECRET/,
    );
    expect(problemsOf(productionEnv({ MEDIAMTX_AUTH_SHARED_SECRET: 'short-secret' })).join('\n')).toMatch(
      /MEDIAMTX_AUTH_SHARED_SECRET/,
    );
    expect(problemsOf(productionEnv({ CAMERA_ALLOWED_CIDRS: '10.0.0.0/33' })).join('\n')).toMatch(/CIDR/);
  });

  // Fixed findings C-03, C-04 and C-05 — kept as regression tests.
  it('C-03 production refuses a catch-all CAMERA_ALLOWED_CIDRS (0.0.0.0/0, ::/0)', () => {
    // A catch-all entry turns "register a camera" into "make the gateway open an RTSP connection,
    // with credentials, to any routable address": the internet and every internal network.
    expect(problemsOf(productionEnv({ CAMERA_ALLOWED_CIDRS: '0.0.0.0/0' })).join('\n')).toMatch(
      /CAMERA_ALLOWED_CIDRS/,
    );
    expect(problemsOf(productionEnv({ CAMERA_ALLOWED_CIDRS: '10.0.0.0/8,::/0' })).join('\n')).toMatch(
      /CAMERA_ALLOWED_CIDRS/,
    );
  });

  it('C-04 production refuses a plain-http MEDIAMTX_WEBRTC_PUBLIC_URL while streaming is enabled', () => {
    // The browser sends the stream token as `Authorization: Bearer …` to this URL.
    expect(
      problemsOf(productionEnv({ MEDIAMTX_WEBRTC_PUBLIC_URL: 'http://stream.example.com:8889' })).join('\n'),
    ).toMatch(/MEDIAMTX_WEBRTC_PUBLIC_URL/);
  });

  it('C-05 IPv6 forms that embed an IPv4 address are judged by the embedded address', async () => {
    // Only reachable with an IPv6 allowlist entry that covers these prefixes (e.g. "::/0"):
    // NAT64 (64:ff9b::/96), 6to4 (2002::/16) and IPv4-compatible (::/96) addresses can be routed
    // to the embedded IPv4 destination by a translator, bypassing the loopback/metadata rules.
    const open = createTargetPolicy({ allowedCidrs: CATCH_ALL, resolver: noDns });
    for (const host of [
      '64:ff9b::a9fe:a9fe',
      '64:ff9b::7f00:1',
      '2002:7f00:1::',
      '::127.0.0.1',
      '::169.254.169.254',
    ]) {
      expect(await open.check(host), host).toEqual({ allowed: false, reason: 'not_allowed' });
    }
  });

  finding('D-03 production refuses a catch-all CAMERA_ALLOWED_CIDRS that is written as two halves', () => {
    // The C-03 guard looks for a prefix length of 0 only. "0.0.0.0/1,128.0.0.0/1" admits exactly
    // the same addresses as "0.0.0.0/0" (the loopback, link-local and metadata rules of the target
    // policy still apply), and so does "::/1,8000::/1" for IPv6.
    expect(problemsOf(productionEnv({ CAMERA_ALLOWED_CIDRS: '0.0.0.0/1,128.0.0.0/1' })).join('\n')).toMatch(
      /CAMERA_ALLOWED_CIDRS/,
    );
    expect(
      problemsOf(productionEnv({ CAMERA_ALLOWED_CIDRS: '10.0.0.0/8,::/1,8000::/1' })).join('\n'),
    ).toMatch(/CAMERA_ALLOWED_CIDRS/);
  });
});
