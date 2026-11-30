import type { Request, RequestHandler, Response } from 'express';
import { authenticateAccessToken } from '../../common/auth/authenticate';
import {
  ACCESS_COOKIE,
  CSRF_COOKIE,
  REFRESH_COOKIE,
  clearAuthCookies,
  setAccessCookie,
  setCsrfCookie,
  setRefreshCookie,
} from '../../common/auth/cookies';
import { getAuth } from '../../common/auth/middleware';
import type { SessionMeta } from '../../common/auth/sessions';
import { isValidCsrfToken, issueCsrfToken } from '../../common/auth/tokens';
import { AppError, UnauthenticatedError } from '../../common/errors';
import { single, validatedBody } from '../../common/validation';
import type {
  ChangePasswordBody,
  LoginBody,
  MfaDisableBody,
  MfaEnableBody,
  MfaVerifyBody,
} from './auth.schema';
import * as service from './auth.service';

const cookieOf = (req: Request, name: string): string | undefined =>
  (req.cookies as Record<string, string | undefined> | undefined)?.[name];

const metaOf = (req: Request): SessionMeta => ({
  ipAddress: req.ip ?? null,
  userAgent: req.get('user-agent') ?? null,
});

function setSessionCookies(
  res: Response,
  tokens: { accessToken: string; refresh: { token: string; expiresAt: Date } | null },
): void {
  setAccessCookie(res, tokens.accessToken);
  if (tokens.refresh) setRefreshCookie(res, tokens.refresh.token, tokens.refresh.expiresAt);
}

/**
 * Issues the CSRF cookie. Idempotent: a still-valid cookie is returned unchanged (and its
 * lifetime extended), so a second browser tab booting never invalidates the first tab's token.
 */
export const csrf: RequestHandler = (req, res) => {
  const existing = cookieOf(req, CSRF_COOKIE);
  const csrfToken = isValidCsrfToken(existing) ? existing : issueCsrfToken();
  setCsrfCookie(res, csrfToken);
  res.setHeader('Cache-Control', 'no-store');
  res.json(single({ csrfToken }));
};

export const login: RequestHandler = async (req, res) => {
  const result = await service.login(validatedBody<LoginBody>(req), metaOf(req));
  res.setHeader('Cache-Control', 'no-store');
  if (result.kind === 'mfa') {
    res.json(single({ mfaRequired: true as const, mfaToken: result.mfaToken }));
    return;
  }
  setSessionCookies(res, result);
  res.json(single({ user: service.toMe(result.auth) }));
};

export const mfaVerify: RequestHandler = async (req, res) => {
  const result = await service.verifyMfa(validatedBody<MfaVerifyBody>(req), metaOf(req));
  setSessionCookies(res, result);
  res.setHeader('Cache-Control', 'no-store');
  res.json(single({ user: service.toMe(result.auth) }));
};

export const refresh: RequestHandler = async (req, res) => {
  try {
    const result = await service.refresh(cookieOf(req, REFRESH_COOKIE), metaOf(req));
    setSessionCookies(res, result);
    res.setHeader('Cache-Control', 'no-store');
    res.json(single({ user: service.toMe(result.auth) }));
  } catch (error) {
    // A failed refresh ends the browser session: drop the now useless cookies.
    if (error instanceof AppError && error.status === 401) clearAuthCookies(res);
    throw error;
  }
};

/**
 * Revokes the current session. The session is identified by the access cookie or — when that
 * one has already expired — by the refresh cookie, so "log out" also works after 15 idle minutes.
 */
export const logout: RequestHandler = async (req, res) => {
  let session: { id: string; userId: string; organizationId: string } | null = null;
  try {
    const auth = await authenticateAccessToken(cookieOf(req, ACCESS_COOKIE));
    session = {
      id: auth.principal.sessionId,
      userId: auth.principal.userId,
      organizationId: auth.principal.organizationId,
    };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    session = await service.findSessionByRefreshToken(cookieOf(req, REFRESH_COOKIE));
  }

  clearAuthCookies(res);
  if (!session) throw new UnauthenticatedError();
  await service.logout(session);
  res.status(204).end();
};

export const me: RequestHandler = (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(single(service.toMe(getAuth(req))));
};

export const changePassword: RequestHandler = async (req, res) => {
  await service.changePassword(getAuth(req), validatedBody<ChangePasswordBody>(req));
  res.status(204).end();
};

export const mfaSetup: RequestHandler = async (req, res) => {
  const result = await service.mfaSetup(getAuth(req));
  res.setHeader('Cache-Control', 'no-store');
  res.json(single(result));
};

export const mfaEnable: RequestHandler = async (req, res) => {
  await service.mfaEnable(getAuth(req), validatedBody<MfaEnableBody>(req).code);
  res.status(204).end();
};

export const mfaDisable: RequestHandler = async (req, res) => {
  await service.mfaDisable(getAuth(req), validatedBody<MfaDisableBody>(req));
  res.status(204).end();
};
