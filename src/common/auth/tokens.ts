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

/** Short-lived proof that the password step of a login succeeded (step 1 of 2 for MFA users). */
export function signMfaToken(userId: string): string {
  return jwt.sign({}, config.AUTH_ACCESS_SECRET, {
    algorithm: 'HS256',
    subject: userId,
    issuer: ISSUER,
    audience: MFA_AUDIENCE,
    expiresIn: MFA_TOKEN_TTL_SECONDS,
  });
}

export function verifyMfaToken(token: string): { userId: string } | null {
  try {
    const payload = jwt.verify(token, config.AUTH_ACCESS_SECRET, {
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience: MFA_AUDIENCE,
    });
    if (typeof payload === 'string' || typeof payload.sub !== 'string') return null;
    return { userId: payload.sub };
  } catch {
    return null;
  }
}

/** New opaque refresh token (256 bits). Only its keyed hash is stored. */
export function generateRefreshToken(): string {
  return randomToken(32);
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
