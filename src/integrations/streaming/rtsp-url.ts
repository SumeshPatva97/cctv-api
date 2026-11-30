import { isIP } from 'node:net';

/**
 * The ONLY place an RTSP source URL is assembled. The result contains the camera password:
 * hand it to the gateway and nothing else — never log it, never put it in an error.
 *
 * MediaMTX echoes (and logs) a source URL it rejects, password included (docs/STREAMING.md
 * §5.2), so the URL built here must always be acceptable: the host is an IP literal that already
 * passed the SSRF policy, the port is numeric, credentials are percent-encoded and every path
 * character outside the URL-safe set is percent-encoded as well.
 */

export type RtspTarget = {
  /** Resolved, policy-checked IP literal (never a hostname). */
  address: string;
  port: number;
  /** As entered by the operator, starting with "/"; may carry a query ("/cam/realmonitor?channel=1"). */
  path: string;
  username?: string | null;
  password?: string | null;
};

/** Thrown for input that must have been rejected earlier. Deliberately carries no values. */
export class RtspUrlError extends Error {
  constructor(reason: 'address' | 'port' | 'path' | 'roundtrip') {
    super(`cannot build RTSP URL: invalid ${reason}`);
    this.name = 'RtspUrlError';
  }
}

/** RFC 3986 userinfo encoding: everything except unreserved characters is escaped. */
function encodeUserinfo(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Characters that may appear literally in the path/query part (RFC 3986 pchar, "/", "?", "%"). */
const PATH_SAFE = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/?%]$/;

function encodePath(path: string): string {
  let encoded = '';
  for (const char of path) {
    if (PATH_SAFE.test(char)) {
      encoded += char;
      continue;
    }
    for (const byte of Buffer.from(char, 'utf8')) {
      encoded += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  // A lone "%" that does not start an escape would be an invalid URL.
  return encoded.replace(/%(?![0-9A-Fa-f]{2})/g, '%25');
}

export function buildRtspUrl(target: RtspTarget): string {
  const family = isIP(target.address);
  if (family === 0) throw new RtspUrlError('address');
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535)
    throw new RtspUrlError('port');
  // eslint-disable-next-line no-control-regex
  if (!target.path.startsWith('/') || /[\s\u0000-\u001f\u007f]/.test(target.path))
    throw new RtspUrlError('path');

  const host = family === 6 ? `[${target.address}]` : target.address;
  const username = target.username ?? '';
  const password = target.password ?? '';
  const user = encodeUserinfo(username);
  const pass = encodeUserinfo(password);
  const userinfo = password !== '' ? `${user}:${pass}@` : username !== '' ? `${user}@` : '';
  const url = `rtsp://${userinfo}${host}:${target.port}${encodePath(target.path)}`;

  // Belt and braces: the URL must parse back to exactly the parts we put in.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RtspUrlError('roundtrip');
  }
  const parsedHost = parsed.hostname.toLowerCase();
  const expectedHost = family === 6 ? new URL(`rtsp://${host}/`).hostname.toLowerCase() : host;
  if (
    parsed.protocol !== 'rtsp:' ||
    parsedHost !== expectedHost ||
    parsed.port !== String(target.port) ||
    parsed.username !== user ||
    parsed.password !== pass ||
    parsed.hash !== ''
  ) {
    throw new RtspUrlError('roundtrip');
  }
  return url;
}
