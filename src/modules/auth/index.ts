import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { authRouter } from './auth.routes';
import {
  changePasswordBodySchema,
  csrfResponseSchema,
  loginBodySchema,
  loginResponseSchema,
  meSchema,
  mfaDisableBodySchema,
  mfaEnableBodySchema,
  mfaSetupResponseSchema,
  mfaVerifyBodySchema,
  sessionResponseSchema,
} from './auth.schema';

const tags = ['Auth'];

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/auth/csrf',
    operationId: 'getCsrfToken',
    tags,
    summary: 'Issue the CSRF cookie and return its value',
    auth: 'public',
    response: { status: 200, data: csrfResponseSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/auth/login',
    operationId: 'login',
    tags,
    summary: 'Sign in with e-mail and password',
    description:
      'Sets the session cookies, or returns an MFA challenge when the account has MFA enabled. ' +
      'Five consecutive failures lock the account for 15 minutes; also rate-limited per IP.',
    auth: 'public',
    request: { body: loginBodySchema },
    response: { status: 200, data: loginResponseSchema },
    errors: ['INVALID_CREDENTIALS', 'ACCOUNT_LOCKED', 'RATE_LIMITED', 'FORBIDDEN'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/auth/mfa/verify',
    operationId: 'verifyMfa',
    tags,
    summary: 'Complete an MFA sign-in',
    auth: 'public',
    request: { body: mfaVerifyBodySchema },
    response: { status: 200, data: sessionResponseSchema },
    errors: ['INVALID_CREDENTIALS', 'ACCOUNT_LOCKED', 'RATE_LIMITED'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/auth/refresh',
    operationId: 'refreshSession',
    tags,
    summary: 'Rotate the refresh token and issue a new access cookie',
    description:
      'Re-use of an already rotated refresh token (outside a ~10 s grace window) revokes the session → `SESSION_REVOKED`.',
    auth: 'refresh',
    response: { status: 200, data: sessionResponseSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/auth/logout',
    operationId: 'logout',
    tags,
    summary: 'Revoke the current session and clear the cookies',
    auth: 'session',
    response: { status: 204 },
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/auth/me',
    operationId: 'getMe',
    tags,
    summary: 'Current user, roles and permissions',
    auth: 'session',
    response: { status: 200, data: meSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/auth/change-password',
    operationId: 'changePassword',
    tags,
    summary: 'Change the own password (revokes every other session)',
    auth: 'session',
    request: { body: changePasswordBodySchema },
    response: { status: 204 },
    errors: ['INVALID_CREDENTIALS', 'RATE_LIMITED'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/auth/mfa/setup',
    operationId: 'setupMfa',
    tags,
    summary: 'Start TOTP enrolment (not enabled until /auth/mfa/enable)',
    auth: 'session',
    response: { status: 200, data: mfaSetupResponseSchema },
    errors: ['CONFLICT'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/auth/mfa/enable',
    operationId: 'enableMfa',
    tags,
    summary: 'Confirm TOTP enrolment with a code',
    auth: 'session',
    request: { body: mfaEnableBodySchema },
    response: { status: 204 },
    errors: ['INVALID_CREDENTIALS', 'CONFLICT', 'RATE_LIMITED'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/auth/mfa/disable',
    operationId: 'disableMfa',
    tags,
    summary: 'Disable TOTP (requires password and a current code)',
    auth: 'session',
    request: { body: mfaDisableBodySchema },
    response: { status: 204 },
    errors: ['INVALID_CREDENTIALS', 'CONFLICT', 'RATE_LIMITED'],
  });
}

export const authModule: ModuleDefinition = {
  name: 'auth',
  basePath: '/auth',
  router: authRouter,
  registerOpenApi,
};
