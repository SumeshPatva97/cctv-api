import type { RequestHandler } from 'express';
import { config } from '../../config';
import { CSRF_COOKIE, CSRF_HEADER } from '../auth/cookies';
import { isValidCsrfToken } from '../auth/tokens';
import { safeEqual } from '../crypto/hash';
import { CsrfError } from '../errors';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** True when the origin is one of the exact origins listed in APP_ORIGIN. */
export function isAllowedOrigin(origin: string): boolean {
  return config.APP_ORIGIN.includes(origin);
}

/**
 * CSRF defence for cookie-authenticated mutations (docs/API-CONTRACT.md §2):
 *  1. Origin allowlist — a mutation carrying an `Origin` (or, failing that, a `Referer`) that
 *     is not listed in APP_ORIGIN is rejected. Browsers always send `Origin` on cross-site
 *     POST/PUT/PATCH/DELETE; non-browser clients without either header fall through to (2).
 *  2. Double submit — header `X-CSRF-Token` must equal the `cctv_csrf` cookie and carry a
 *     valid server signature.
 * Applies to every POST/PUT/PATCH/DELETE under /api/v1, including login/refresh/logout.
 */
export const csrfProtection: RequestHandler = (req, _res, next) => {
  if (SAFE_METHODS.has(req.method)) {
    next();
    return;
  }

  const origin = req.get('origin');
  if (origin !== undefined) {
    if (!isAllowedOrigin(origin)) throw new CsrfError('Request origin is not allowed');
  } else {
    const referer = req.get('referer');
    if (referer !== undefined) {
      let refererOrigin: string | null = null;
      try {
        refererOrigin = new URL(referer).origin;
      } catch {
        refererOrigin = null;
      }
      if (refererOrigin === null || !isAllowedOrigin(refererOrigin)) {
        throw new CsrfError('Request origin is not allowed');
      }
    }
  }

  const cookies = req.cookies as Record<string, string | undefined> | undefined;
  const cookieToken = cookies?.[CSRF_COOKIE];
  const headerToken = req.get(CSRF_HEADER);
  if (
    typeof cookieToken !== 'string' ||
    typeof headerToken !== 'string' ||
    cookieToken.length === 0 ||
    !safeEqual(cookieToken, headerToken) ||
    !isValidCsrfToken(headerToken)
  ) {
    throw new CsrfError('Missing or invalid CSRF token');
  }
  next();
};
