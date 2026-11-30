import type { Request, RequestHandler } from 'express';
import { requestContext } from '../context/request-context';
import {
  ForbiddenError,
  MfaEnrollmentRequiredError,
  PasswordChangeRequiredError,
  UnauthenticatedError,
} from '../errors';
import { authenticateAccessToken, type AuthContext } from './authenticate';
import { ACCESS_COOKIE } from './cookies';
import type { PermissionKey } from './permissions';
import { hasPermission, type PermissionCheckOptions, type Principal } from './principal';

async function attachAuth(req: Request): Promise<AuthContext> {
  const cookies = req.cookies as Record<string, string | undefined> | undefined;
  const auth = await authenticateAccessToken(cookies?.[ACCESS_COOKIE]);
  req.auth = auth;
  req.principal = auth.principal;
  requestContext.setPrincipal(auth.principal);
  return auth;
}

/**
 * Authenticates the caller from the `cctv_at` cookie WITHOUT enforcing the password-change and
 * MFA-enrolment gates. Only the `/auth/*` endpoints use this — a gated user must still be able
 * to read `/auth/me`, change the password, enrol MFA and log out.
 */
export const requireSession: RequestHandler = async (req, _res, next) => {
  await attachAuth(req);
  next();
};

/**
 * Authenticates the caller from the `cctv_at` cookie and enforces the gates of the contract:
 * `403 PASSWORD_CHANGE_REQUIRED` while `mustChangePassword` is set and
 * `403 MFA_ENROLLMENT_REQUIRED` while the organization requires MFA the user has not enrolled.
 *
 * Fails with `401 UNAUTHENTICATED` (missing/expired/invalid cookie — the client refreshes once)
 * or `401 SESSION_REVOKED` (revoked session, disabled user — the client goes to login).
 * On success `req.principal` and `req.auth` are set.
 */
export const requireAuth: RequestHandler = async (req, _res, next) => {
  const auth = await attachAuth(req);
  if (auth.user.mustChangePassword) throw new PasswordChangeRequiredError();
  if (auth.mfaEnrollmentRequired) throw new MfaEnrollmentRequiredError();
  next();
};

/**
 * Requires the principal to hold the permission — or ANY of the permissions when given an
 * array. With `{ organizationWide: true }` a site-limited grant is not sufficient (use for
 * users, roles, sites, departments, shifts, audit and settings).
 *
 * This is the coarse gate only. Record-level access (data scope, camera scope, tenant) must
 * additionally go through the scope resolvers in `common/auth/scope.ts`.
 * Must run after `requireAuth`.
 */
export function requirePermission(
  permission: PermissionKey | readonly PermissionKey[],
  options: PermissionCheckOptions = {},
): RequestHandler {
  return (req, _res, next) => {
    const principal = req.principal;
    if (!principal) {
      next(new UnauthenticatedError());
      return;
    }
    if (!hasPermission(principal, permission, options)) {
      next(new ForbiddenError());
      return;
    }
    next();
  };
}

/** The authenticated principal of a request (throws 401 when `requireAuth` did not run). */
export function getPrincipal(req: Request): Principal {
  if (!req.principal) throw new UnauthenticatedError();
  return req.principal;
}

/** The full auth context of a request (throws 401 when `requireAuth` did not run). */
export function getAuth(req: Request): AuthContext {
  if (!req.auth) throw new UnauthenticatedError();
  return req.auth;
}
