import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * SSRF guard for camera targets (docs/API-CONTRACT.md §8 "Target validation").
 *
 * A camera host is accepted only when EVERY address it resolves to lies inside
 * CAMERA_ALLOWED_CIDRS. The caller then hands the returned IP literal — never the hostname — to
 * the gateway, so a DNS answer that changes between this check and the gateway's connect
 * (DNS rebinding) cannot redirect the pull. The check is repeated on every (re)provision.
 *
 * Rules, in order:
 *   1. Ambiguous numeric spellings that `getaddrinfo` would silently turn into an IPv4 address
 *      ("2130706433", "0x7f.0.0.1", "0177.0.0.1", "127.1") are rejected outright.
 *   2. IPv4-mapped IPv6 literals/answers ("::ffff:10.0.0.5") are judged as the embedded IPv4.
 *   3. Never allowed, whatever the allowlist says: unspecified, multicast, broadcast and the
 *      cloud metadata addresses (169.254.169.254, fd00:ec2::254).
 *   4. Loopback and link-local addresses are allowed only by an allowlist entry that itself lies
 *      inside that range (e.g. "127.0.0.1/32" for local development). A wide entry such as
 *      "0.0.0.0/0" or "::/0" does NOT open them.
 *   5. Everything else must match an allowlist entry. An empty allowlist rejects everything.
 *   6. IPv6 addresses that carry an IPv4 destination a translator or relay would deliver to —
 *      NAT64 (64:ff9b::/96, 64:ff9b:1::/48), 6to4 (2002::/16), Teredo (2001::/32) and
 *      IPv4-compatible (::/96) — must pass rules 3–5 BOTH as the IPv6 address and as the
 *      embedded IPv4. So "64:ff9b::7f00:1" is loopback and "2002:a9fe:a9fe::" is the metadata
 *      address, even under "::/0".
 */

export type ResolvedAddress = { address: string; family: 4 | 6 };
export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export type TargetDecision =
  | { allowed: true; address: string; family: 4 | 6 }
  | {
      allowed: false;
      /** `invalid_host`: not a usable host. `unresolvable`: DNS gave nothing. `not_allowed`: outside the allowlist. */
      reason: 'invalid_host' | 'unresolvable' | 'not_allowed';
    };

export type TargetPolicy = { check(host: string): Promise<TargetDecision> };

export type TargetPolicyOptions = {
  allowedCidrs: readonly string[];
  resolver?: HostResolver;
  lookupTimeoutMs?: number;
};

type Family = 'ipv4' | 'ipv6';
type Range = { base: string; bits: number; family: Family };

const NEVER_ALLOWED: readonly Range[] = [
  { base: '0.0.0.0', bits: 8, family: 'ipv4' },
  { base: '224.0.0.0', bits: 4, family: 'ipv4' },
  { base: '255.255.255.255', bits: 32, family: 'ipv4' },
  { base: '169.254.169.254', bits: 32, family: 'ipv4' },
  { base: '::', bits: 128, family: 'ipv6' },
  { base: 'ff00::', bits: 8, family: 'ipv6' },
  { base: 'fd00:ec2::254', bits: 128, family: 'ipv6' },
];

/** Ranges that only an allowlist entry lying inside them can open. */
const EXPLICIT_ONLY: readonly Range[] = [
  { base: '127.0.0.0', bits: 8, family: 'ipv4' },
  { base: '169.254.0.0', bits: 16, family: 'ipv4' },
  { base: '::1', bits: 128, family: 'ipv6' },
  { base: 'fe80::', bits: 10, family: 'ipv6' },
];

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
/** A final label made only of digits, or hex with 0x: no real TLD looks like this. */
const NUMERIC_LABEL = /^(0x[0-9a-f]*|\d+)$/;

function blockListOf(ranges: readonly Range[]): BlockList {
  const list = new BlockList();
  for (const range of ranges) list.addSubnet(range.base, range.bits, range.family);
  return list;
}

/** Parses an IPv6 literal (no zone id) into 16 bytes; null when malformed. */
export function parseIpv6(input: string): Uint8Array | null {
  if (isIP(input) !== 6 || input.includes('%')) return null;
  let text = input;
  const bytes = new Uint8Array(16);

  // Embedded dotted IPv4 tail ("::ffff:10.0.0.5").
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    if (octets.length !== 4) return null;
    const high = ((octets[0] ?? 0) << 8) | (octets[1] ?? 0);
    const low = ((octets[2] ?? 0) << 8) | (octets[3] ?? 0);
    text = `${text.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  if (groups.length !== 8) return null;
  for (const [index, group] of groups.entries()) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    const value = parseInt(group, 16);
    bytes[index * 2] = value >> 8;
    bytes[index * 2 + 1] = value & 0xff;
  }
  return bytes;
}

function formatIpv6(bytes: Uint8Array): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0)).toString(16));
  return groups.join(':');
}

/**
 * Canonical form of an IP literal: IPv4 as dotted quad, IPv6 as eight hextets, and an
 * IPv4-mapped IPv6 address as its embedded IPv4. Null when `value` is not an IP literal.
 */
export function canonicalIp(value: string): ResolvedAddress | null {
  const family = isIP(value);
  if (family === 4) return { address: value, family: 4 };
  if (family !== 6) return null;
  const bytes = parseIpv6(value);
  if (!bytes) return null;
  const mapped =
    bytes.subarray(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (mapped) return { address: `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`, family: 4 };
  return { address: formatIpv6(bytes), family: 6 };
}

/**
 * The IPv4 destination an IPv6 address stands for when a NAT64/6to4/Teredo translator handles
 * it, as a dotted quad; null for an ordinary IPv6 address. `address` is `canonicalIp` output.
 */
export function embeddedIpv4(address: string): string | null {
  const bytes = parseIpv6(address);
  if (!bytes) return null;
  const quad = (offset: number): string =>
    `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`;
  const zero = (from: number, to: number): boolean => bytes.subarray(from, to).every((byte) => byte === 0);
  const starts = (...prefix: number[]): boolean => prefix.every((byte, index) => bytes[index] === byte);

  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052) and local-use 64:ff9b:1::/48 (RFC 8215).
  if (starts(0x00, 0x64, 0xff, 0x9b) && (zero(4, 12) || (bytes[4] === 0 && bytes[5] === 1))) return quad(12);
  // 6to4 2002:V4ADDR::/48 (RFC 3056).
  if (starts(0x20, 0x02)) return quad(2);
  // Teredo 2001:0000::/32 (RFC 4380): the client's IPv4 is stored inverted in the last 4 bytes.
  if (starts(0x20, 0x01, 0x00, 0x00)) {
    return [12, 13, 14, 15].map((index) => (bytes[index] ?? 0) ^ 0xff).join('.');
  }
  // IPv4-compatible ::a.b.c.d (deprecated, RFC 4291) — but not "::" and "::1".
  if (zero(0, 12) && !(zero(12, 15) && (bytes[15] ?? 0) <= 1)) return quad(12);
  return null;
}

const systemResolver: HostResolver = async (hostname) => {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => ({ address: answer.address, family: answer.family === 6 ? 6 : 4 }));
};

export function createTargetPolicy(options: TargetPolicyOptions): TargetPolicy {
  const resolver = options.resolver ?? systemResolver;
  const lookupTimeoutMs = options.lookupTimeoutMs ?? 3_000;

  const never = blockListOf(NEVER_ALLOWED);
  const explicitOnly = blockListOf(EXPLICIT_ONLY);
  const general = new BlockList();
  const insideExplicitOnly = new BlockList();

  for (const cidr of options.allowedCidrs) {
    const [rawBase = '', rawBits = ''] = cidr.trim().split('/');
    const base = canonicalIp(rawBase);
    const bits = Number(rawBits);
    if (!base || !Number.isInteger(bits) || bits < 0 || bits > (base.family === 4 ? 32 : 128)) continue;
    const family: Family = base.family === 4 ? 'ipv4' : 'ipv6';
    general.addSubnet(base.address, bits, family);
    const enclosing = EXPLICIT_ONLY.find(
      (range) =>
        range.family === family && bits >= range.bits && blockListOf([range]).check(base.address, family),
    );
    if (enclosing) insideExplicitOnly.addSubnet(base.address, bits, family);
  }

  const passesRules = (candidate: ResolvedAddress): boolean => {
    const family: Family = candidate.family === 4 ? 'ipv4' : 'ipv6';
    if (never.check(candidate.address, family)) return false;
    if (explicitOnly.check(candidate.address, family))
      return insideExplicitOnly.check(candidate.address, family);
    return general.check(candidate.address, family);
  };

  const addressAllowed = (candidate: ResolvedAddress): boolean => {
    if (!passesRules(candidate)) return false;
    if (candidate.family === 4) return true;
    // Rule 6: an IPv6 address a translator turns into IPv4 is also judged as that IPv4.
    const embedded = embeddedIpv4(candidate.address);
    return embedded === null || passesRules({ address: embedded, family: 4 });
  };

  async function check(rawHost: string): Promise<TargetDecision> {
    let host = rawHost.trim().toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    if (host === '') return { allowed: false, reason: 'invalid_host' };

    const literal = canonicalIp(host);
    if (literal) {
      return addressAllowed(literal)
        ? { allowed: true, ...literal }
        : { allowed: false, reason: 'not_allowed' };
    }
    // Anything that still looks like an IP (zone ids, malformed IPv6) is not a hostname.
    if (host.includes(':') || host.includes('%')) return { allowed: false, reason: 'invalid_host' };

    if (host.endsWith('.')) host = host.slice(0, -1);
    if (!HOSTNAME.test(host)) return { allowed: false, reason: 'invalid_host' };
    const lastLabel = host.slice(host.lastIndexOf('.') + 1);
    if (NUMERIC_LABEL.test(lastLabel)) return { allowed: false, reason: 'invalid_host' };

    let answers: ResolvedAddress[];
    let timer: NodeJS.Timeout | undefined;
    try {
      answers = await Promise.race([
        resolver(host),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('dns lookup timed out')), lookupTimeoutMs);
        }),
      ]);
    } catch {
      return { allowed: false, reason: 'unresolvable' };
    } finally {
      clearTimeout(timer);
    }
    if (answers.length === 0) return { allowed: false, reason: 'unresolvable' };

    const canonical: ResolvedAddress[] = [];
    for (const answer of answers) {
      const address = canonicalIp(answer.address);
      // One answer outside the allowlist poisons the whole name (mixed public/private answers).
      if (!address || !addressAllowed(address)) return { allowed: false, reason: 'not_allowed' };
      canonical.push(address);
    }
    const chosen = canonical.find((address) => address.family === 4) ?? canonical[0];
    if (!chosen) return { allowed: false, reason: 'unresolvable' };
    return { allowed: true, ...chosen };
  }

  return { check };
}
