import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../../config';
import { hmacSha256Hex, randomToken, safeEqual } from '../crypto/hash';

/** Lifetimes (seconds). */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
/** A session can be kept alive by refreshing, but never beyond this absolute age. */
export const SESSION_ABSOLUTE_TTL_SECONDS = 30 * 24 * 60 * 60;
export const MFA_TOKEN_TTL_SECONDS = 5 * 60;
export const CSRF_TOKEN_TTL_SECONDS = REFRESH_TOKEN_TTL_SECONDS;

const ISSUER = 'cctv-api';
const ACCESS_AUDIENCE = 'cctv-api:access';
const MFA_AUDIENCE = 'cctv-api:mfa';

export type AccessTokenClaims = { userId: string; sessionId: string; organizationId: string };

export function signAccessToken(claims: AccessTokenClaims): string {
  return jwt.sign({ sid: claims.sessionId, org: claims.organizationId }, config.AUTH_ACCESS_SECRET, {
    algorithm: 'HS256',
    subject: claims.userId,
    issuer: ISSUER,
    audience: ACCESS_AUDIENCE,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
  });
}

/** Returns the claims of a valid, unexpired access token; null otherwise. */
export function verifyAccessToken(token: string): AccessTokenClaims | null {
  try {
    const payload = jwt.verify(token, config.AUTH_ACCESS_SECRET, {
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience: ACCESS_AUDIENCE,
    });
    if (typeof payload === 'string') return null;
    const { sub, sid, org } = payload as jwt.JwtPayload & { sid?: unknown; org?: unknown };
    if (typeof sub !== 'string' || typeof sid !== 'string' || typeof org !== 'string') return null;
    return { userId: sub, sessionId: sid, organizationId: org };
  } catch {
    return null;
  }
}

/**
 * Short-lived proof that the password step of a login succeeded (step 1 of 2 for MFA users).
 * It carries a random id so that the verification step can accept each token only once.
 */
export function signMfaToken(userId: string): string {
  return jwt.sign({}, config.AUTH_ACCESS_SECRET, {
    algorithm: 'HS256',
    subject: userId,
    issuer: ISSUER,
    audience: MFA_AUDIENCE,
    expiresIn: MFA_TOKEN_TTL_SECONDS,
    jwtid: randomUUID(),
  });
}

export function verifyMfaToken(token: string): { userId: string; tokenId: string } | null {
  try {
    const payload = jwt.verify(token, config.AUTH_ACCESS_SECRET, {
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience: MFA_AUDIENCE,
    });
    if (typeof payload === 'string' || typeof payload.sub !== 'string') return null;
    if (typeof payload.jti !== 'string' || payload.jti.length === 0) return null;
    return { userId: payload.sub, tokenId: payload.jti };
  } catch {
    return null;
  }
}

/**
 * New refresh token for a session: `<sessionId>.<256 random bits>.<mac>`. Opaque to the client;
 * only its keyed hash is stored. The session id and the MAC let the API recognise a token of
 * this session that was superseded long ago (see `refreshTokenSession`) without keeping a
 * history of token hashes.
 */
export function generateRefreshToken(sessionId: string): string {
  const body = `${sessionId}.${randomToken(32)}`;
  return `${body}.${refreshTokenMac(body)}`;
}

/**
 * The session a refresh token was issued for — for ANY token this API ever issued for it, however
 * many rotations ago. Null for anything that does not carry a valid MAC (tokens in the format
 * used before the session id was embedded, garbage, forgeries).
 */
export function refreshTokenSession(token: string): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [sessionId = '', nonce = '', mac = ''] = parts;
  if (!/^[0-9a-f-]{36}$/i.test(sessionId) || nonce.length === 0) return null;
  return safeEqual(mac, refreshTokenMac(`${sessionId}.${nonce}`)) ? sessionId : null;
}

function refreshTokenMac(body: string): string {
  return hmacSha256Hex(config.AUTH_REFRESH_SECRET, `refresh-token:${body}`);
}

/** HMAC-SHA256(AUTH_REFRESH_SECRET, token) — the value stored in sessions.refresh_token_hash. */
export function hashRefreshToken(token: string): string {
  return hmacSha256Hex(config.AUTH_REFRESH_SECRET, token);
}

/**
 * CSRF token for the double-submit cookie. It is signed ("<nonce>.<hmac>") so a cookie planted
 * by a sibling sub-domain cannot be turned into a valid token.
 */
export function issueCsrfToken(): string {
  const nonce = randomToken(24);
  return `${nonce}.${csrfSignature(nonce)}`;
}

export function isValidCsrfToken(token: unknown): token is string {
  if (typeof token !== 'string' || token.length > 256) return false;
  const separator = token.indexOf('.');
  if (separator <= 0) return false;
  const nonce = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  return safeEqual(signature, csrfSignature(nonce));
}

function csrfSignature(nonce: string): string {
  return hmacSha256Hex(config.AUTH_ACCESS_SECRET, `csrf:${nonce}`);
}
