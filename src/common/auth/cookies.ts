import type { CookieOptions, Response } from 'express';
import { config } from '../../config';
import { ACCESS_TOKEN_TTL_SECONDS, CSRF_TOKEN_TTL_SECONDS, REFRESH_TOKEN_TTL_SECONDS } from './tokens';

/** Cookie names and paths of the contract (docs/API-CONTRACT.md §2). */
export const ACCESS_COOKIE = 'cctv_at';
export const REFRESH_COOKIE = 'cctv_rt';
export const CSRF_COOKIE = 'cctv_csrf';
export const CSRF_HEADER = 'x-csrf-token';

export const API_PREFIX = '/api/v1';
const REFRESH_COOKIE_PATH = `${API_PREFIX}/auth`;

function baseOptions(): CookieOptions {
  return {
    sameSite: 'lax',
    secure: config.COOKIE_SECURE,
    ...(config.COOKIE_DOMAIN ? { domain: config.COOKIE_DOMAIN } : {}),
  };
}

export function setAccessCookie(res: Response, token: string): void {
  res.cookie(ACCESS_COOKIE, token, {
    ...baseOptions(),
    httpOnly: true,
    path: '/',
    maxAge: ACCESS_TOKEN_TTL_SECONDS * 1000,
  });
}

export function setRefreshCookie(res: Response, token: string, expiresAt: Date): void {
  const maxAge = Math.max(0, Math.min(REFRESH_TOKEN_TTL_SECONDS * 1000, expiresAt.getTime() - Date.now()));
  res.cookie(REFRESH_COOKIE, token, { ...baseOptions(), httpOnly: true, path: REFRESH_COOKIE_PATH, maxAge });
}

/** The CSRF cookie is intentionally readable by the web app (double submit). */
export function setCsrfCookie(res: Response, token: string): void {
  res.cookie(CSRF_COOKIE, token, {
    ...baseOptions(),
    httpOnly: false,
    path: '/',
    maxAge: CSRF_TOKEN_TTL_SECONDS * 1000,
  });
}

export function clearAuthCookies(res: Response): void {
  res.clearCookie(ACCESS_COOKIE, { ...baseOptions(), httpOnly: true, path: '/' });
  res.clearCookie(REFRESH_COOKIE, { ...baseOptions(), httpOnly: true, path: REFRESH_COOKIE_PATH });
}

/** Minimal Cookie-header parser for the Socket.IO handshake (no Express there). */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const rawValue = part.slice(index + 1).trim();
    if (!name || name in cookies) continue;
    try {
      cookies[name] = decodeURIComponent(rawValue.replace(/^"(.*)"$/, '$1'));
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}
