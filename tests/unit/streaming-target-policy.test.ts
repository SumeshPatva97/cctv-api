import { describe, expect, it, vi } from 'vitest';
import {
  canonicalIp,
  createTargetPolicy,
  embeddedIpv4,
  parseIpv6,
  type HostResolver,
} from '../../src/integrations/streaming/target-policy';
import { fakeResolver } from '../helpers/streaming';

/**
 * SSRF allowlist for camera targets: literal addresses, alternative IP spellings, IPv6 forms,
 * and hostnames whose DNS answers are blocked or mixed.
 */

const PRIVATE = ['192.168.0.0/16', '10.0.0.0/8', 'fd12:3456::/32'];
const neverCalled: HostResolver = async () => {
  throw new Error('the resolver must not be used for IP literals');
};
const policy = (allowedCidrs: string[], hosts: Record<string, string[]> = {}) =>
  createTargetPolicy({ allowedCidrs, resolver: fakeResolver(hosts) });

describe('IP literals', () => {
  it('allows addresses inside the allowlist and returns the canonical literal', async () => {
    const p = createTargetPolicy({ allowedCidrs: PRIVATE, resolver: neverCalled });
    expect(await p.check('192.168.10.21')).toEqual({ allowed: true, address: '192.168.10.21', family: 4 });
    expect(await p.check(' 10.1.2.3 ')).toEqual({ allowed: true, address: '10.1.2.3', family: 4 });
    expect(await p.check('[fd12:3456::21]')).toEqual({
      allowed: true,
      address: 'fd12:3456:0:0:0:0:0:21',
      family: 6,
    });
  });

  it.each([
    ['public address', '8.8.8.8'],
    ['other private range', '172.16.0.5'],
    ['loopback', '127.0.0.1'],
    ['loopback (other)', '127.8.9.10'],
    ['link-local', '169.254.10.10'],
    ['cloud metadata', '169.254.169.254'],
    ['unspecified', '0.0.0.0'],
    ['broadcast', '255.255.255.255'],
    ['multicast', '224.0.0.251'],
    ['IPv6 loopback', '::1'],
    ['IPv6 loopback, long form', '0:0:0:0:0:0:0:1'],
    ['IPv6 unspecified', '::'],
    ['IPv6 link-local', 'fe80::1'],
    ['IPv6 unique-local outside the list', 'fd00::1'],
    ['IPv6 public', '2001:4860:4860::8888'],
    ['IPv6 metadata', 'fd00:ec2::254'],
    ['IPv4-mapped loopback', '::ffff:127.0.0.1'],
    ['IPv4-mapped loopback, hex form', '::ffff:7f00:1'],
    ['IPv4-mapped metadata', '::ffff:169.254.169.254'],
    ['IPv4-mapped public', '::ffff:8.8.8.8'],
    ['IPv4-compatible loopback', '::127.0.0.1'],
    ['NAT64 of loopback', '64:ff9b::7f00:1'],
    ['6to4 of loopback', '2002:7f00:1::'],
  ])('rejects %s (%s)', async (_label, host) => {
    const p = createTargetPolicy({ allowedCidrs: PRIVATE, resolver: neverCalled });
    expect(await p.check(host)).toEqual({ allowed: false, reason: 'not_allowed' });
  });

  it('judges an IPv4-mapped IPv6 literal as its IPv4 address and hands out the IPv4 form', async () => {
    const p = createTargetPolicy({ allowedCidrs: PRIVATE, resolver: neverCalled });
    expect(await p.check('::ffff:10.1.2.3')).toEqual({ allowed: true, address: '10.1.2.3', family: 4 });
    expect(await p.check('::ffff:a01:203')).toEqual({ allowed: true, address: '10.1.2.3', family: 4 });
  });

  it.each([
    ['decimal', '2130706433'],
    ['hex', '0x7f000001'],
    ['dotted hex', '0x7f.0.0.1'],
    ['dotted octal', '0177.0.0.1'],
    ['leading zeros', '010.0.0.1'],
    ['short form', '127.1'],
    ['short form, allowed-looking', '10.1'],
    ['zone id', 'fe80::1%eth0'],
    ['malformed IPv6', '1::2::3'],
    ['empty', '   '],
    ['with scheme', 'rtsp://10.0.0.1'],
    ['with credentials', 'user@10.0.0.1'],
    ['with port', '10.0.0.1:554'],
    ['with path', '10.0.0.1/stream'],
    ['with space', '10.0.0.1 evil.example'],
    ['underscore label', 'cam_1.local'],
  ])('rejects the ambiguous / malformed host %s (%s) without resolving it', async (_label, host) => {
    const resolver = vi.fn<HostResolver>(async () => [{ address: '10.0.0.1', family: 4 }]);
    // Even an allowlist that covers what the spelling would decode to must not help.
    const p = createTargetPolicy({ allowedCidrs: ['0.0.0.0/0', '127.0.0.0/8', '10.0.0.0/8'], resolver });
    expect(await p.check(host)).toEqual({ allowed: false, reason: 'invalid_host' });
    expect(resolver).not.toHaveBeenCalled();
  });
});

describe('allowlist semantics', () => {
  it('rejects everything when the allowlist is empty', async () => {
    const p = policy([], { 'cam.corp.example': ['10.0.0.5'] });
    for (const host of ['10.0.0.5', '192.168.1.1', '127.0.0.1', '::1', 'cam.corp.example']) {
      expect(await p.check(host), host).toEqual({ allowed: false, reason: 'not_allowed' });
    }
  });

  it('a catch-all entry does not open loopback, link-local or metadata addresses', async () => {
    const p = policy(['0.0.0.0/0', '::/0']);
    expect(await p.check('8.8.8.8')).toMatchObject({ allowed: true });
    expect(await p.check('2001:db8::1')).toMatchObject({ allowed: true });
    for (const host of [
      '127.0.0.1',
      '169.254.1.1',
      '169.254.169.254',
      '::1',
      'fe80::1',
      '0.0.0.0',
      '224.0.0.1',
    ]) {
      expect(await p.check(host), host).toEqual({ allowed: false, reason: 'not_allowed' });
    }
  });

  it('an IPv6 address that stands for an IPv4 destination is also judged as that IPv4', async () => {
    // Under "::/0" these would otherwise be ordinary public IPv6 addresses, and a NAT64 gateway
    // or a 6to4/Teredo relay would deliver the connection to the embedded IPv4.
    const open = policy(['0.0.0.0/0', '::/0']);
    for (const host of [
      '64:ff9b::a9fe:a9fe', // NAT64 → 169.254.169.254 (cloud metadata)
      '64:ff9b::7f00:1', // NAT64 → 127.0.0.1
      '64:ff9b:1::7f00:1', // local-use NAT64 → 127.0.0.1
      '2002:7f00:1::', // 6to4 → 127.0.0.1
      '2002:a9fe:a9fe::1', // 6to4 → 169.254.169.254
      '::127.0.0.1', // IPv4-compatible → 127.0.0.1
      '::169.254.169.254',
      '2001:0:4136:e378:8000:63bf:80ff:fffe', // Teredo, client 127.0.0.1
    ]) {
      expect(await open.check(host), host).toEqual({ allowed: false, reason: 'not_allowed' });
    }
    // An embedded address the IPv4 rules accept keeps working, as the IPv6 literal.
    expect(await open.check('64:ff9b::808:808')).toEqual({
      allowed: true,
      address: '64:ff9b:0:0:0:0:808:808',
      family: 6,
    });

    // The IPv4 allowlist applies to the embedded address too: only 10/8 is listed here.
    const tenOnly = policy(['10.0.0.0/8', '64:ff9b::/96']);
    expect(await tenOnly.check('64:ff9b::a00:5')).toMatchObject({ allowed: true, family: 6 });
    expect(await tenOnly.check('64:ff9b::c0a8:105')).toEqual({ allowed: false, reason: 'not_allowed' });
    // …and for names that resolve to such an address.
    const named = policy(['0.0.0.0/0', '::/0'], { 'cam.example.test': ['64:ff9b::7f00:1'] });
    expect(await named.check('cam.example.test')).toEqual({ allowed: false, reason: 'not_allowed' });
  });

  it('loopback / link-local are opened only by an entry inside that range (local development)', async () => {
    const p = policy(['127.0.0.1/32', '169.254.10.0/24', '::1/128']);
    expect(await p.check('127.0.0.1')).toEqual({ allowed: true, address: '127.0.0.1', family: 4 });
    expect(await p.check('::ffff:127.0.0.1')).toEqual({ allowed: true, address: '127.0.0.1', family: 4 });
    expect(await p.check('::1')).toMatchObject({ allowed: true, family: 6 });
    expect(await p.check('169.254.10.7')).toMatchObject({ allowed: true });
    expect(await p.check('127.0.0.2')).toEqual({ allowed: false, reason: 'not_allowed' });
    expect(await p.check('169.254.11.7')).toEqual({ allowed: false, reason: 'not_allowed' });
  });

  it('the metadata address stays blocked even when its range is listed explicitly', async () => {
    const p = policy(['169.254.0.0/16', '169.254.169.254/32', 'fd00:ec2::254/128']);
    expect(await p.check('169.254.169.254')).toEqual({ allowed: false, reason: 'not_allowed' });
    expect(await p.check('fd00:ec2::254')).toEqual({ allowed: false, reason: 'not_allowed' });
    expect(await p.check('169.254.20.20')).toMatchObject({ allowed: true });
  });
});

describe('hostnames', () => {
  const hosts = {
    'cam-01.corp.example': ['10.20.30.40'],
    'dual.corp.example': ['fd12:3456::9', '10.20.30.41'],
    'v6only.corp.example': ['fd12:3456::9'],
    'rebind.attacker.example': ['127.0.0.1'],
    'metadata.attacker.example': ['169.254.169.254'],
    'mixed.attacker.example': ['10.20.30.40', '127.0.0.1'],
    'mixed6.attacker.example': ['10.20.30.40', '::1'],
    'mapped.attacker.example': ['::ffff:127.0.0.1'],
    'public.example': ['93.184.216.34'],
    'empty.example': [],
    'garbage.example': ['not-an-ip'],
  };

  it('resolves, checks EVERY answer and returns an IP literal (IPv4 preferred)', async () => {
    const p = policy(PRIVATE, hosts);
    expect(await p.check('cam-01.corp.example')).toEqual({
      allowed: true,
      address: '10.20.30.40',
      family: 4,
    });
    expect(await p.check('CAM-01.Corp.Example.')).toEqual({
      allowed: true,
      address: '10.20.30.40',
      family: 4,
    });
    expect(await p.check('dual.corp.example')).toEqual({ allowed: true, address: '10.20.30.41', family: 4 });
    expect(await p.check('v6only.corp.example')).toEqual({
      allowed: true,
      address: 'fd12:3456:0:0:0:0:0:9',
      family: 6,
    });
  });

  it.each([
    'rebind.attacker.example',
    'metadata.attacker.example',
    'mixed.attacker.example',
    'mixed6.attacker.example',
    'mapped.attacker.example',
    'public.example',
    'garbage.example',
  ])('rejects %s (a blocked or mixed answer poisons the whole name)', async (host) => {
    expect(await policy(PRIVATE, hosts).check(host)).toEqual({ allowed: false, reason: 'not_allowed' });
  });

  it('reports names that do not resolve (or resolve to nothing) as unresolvable', async () => {
    const p = policy(PRIVATE, hosts);
    expect(await p.check('nx.corp.example')).toEqual({ allowed: false, reason: 'unresolvable' });
    expect(await p.check('empty.example')).toEqual({ allowed: false, reason: 'unresolvable' });
  });

  it('gives up on a resolver that hangs', async () => {
    const p = createTargetPolicy({
      allowedCidrs: PRIVATE,
      resolver: () => new Promise(() => undefined),
      lookupTimeoutMs: 30,
    });
    expect(await p.check('slow.corp.example')).toEqual({ allowed: false, reason: 'unresolvable' });
  });

  it('is evaluated again on every call (a changed DNS answer is noticed)', async () => {
    let answer = '10.20.30.40';
    const p = createTargetPolicy({
      allowedCidrs: PRIVATE,
      resolver: async () => [{ address: answer, family: 4 }],
    });
    expect(await p.check('cam.corp.example')).toMatchObject({ allowed: true, address: '10.20.30.40' });
    answer = '127.0.0.1';
    expect(await p.check('cam.corp.example')).toEqual({ allowed: false, reason: 'not_allowed' });
  });
});

describe('address parsing helpers', () => {
  it('parseIpv6 expands every notation to 16 bytes', () => {
    expect([...parseIpv6('::1')!]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    expect([...parseIpv6('::ffff:1.2.3.4')!].slice(10)).toEqual([255, 255, 1, 2, 3, 4]);
    expect(parseIpv6('1::2::3')).toBeNull();
    expect(parseIpv6('fe80::1%eth0')).toBeNull();
    expect(parseIpv6('10.0.0.1')).toBeNull();
  });

  it('embeddedIpv4 finds the IPv4 destination of translated addresses only', () => {
    expect(embeddedIpv4('64:ff9b::7f00:1')).toBe('127.0.0.1');
    expect(embeddedIpv4('64:ff9b:1:0:0:0:a00:5')).toBe('10.0.0.5');
    expect(embeddedIpv4('2002:c0a8:105::')).toBe('192.168.1.5');
    expect(embeddedIpv4('::10.1.2.3')).toBe('10.1.2.3');
    expect(embeddedIpv4('2001:0:4136:e378:8000:63bf:3fff:fdd2')).toBe('192.0.2.45');
    for (const ordinary of ['::', '::1', 'fd12:3456::21', '2001:db8::1', '2001:4860:4860::8888', 'fe80::1']) {
      expect(embeddedIpv4(ordinary), ordinary).toBeNull();
    }
  });

  it('canonicalIp unifies spellings of the same address', () => {
    expect(canonicalIp('0:0:0:0:0:0:0:1')).toEqual(canonicalIp('::1'));
    expect(canonicalIp('::FFFF:10.0.0.1')).toEqual({ address: '10.0.0.1', family: 4 });
    expect(canonicalIp('010.0.0.1')).toBeNull();
    expect(canonicalIp('example.com')).toBeNull();
  });
});
