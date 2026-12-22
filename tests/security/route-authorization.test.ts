import { randomUUID } from 'node:crypto';
import type { RequestHandler, Router } from 'express';
import { beforeEach, describe, expect, it } from 'vitest';
import { requireAuth, requirePermission, requireSession } from '../../src/common/auth/middleware';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import { modules } from '../../src/modules';
import { ApiClient, loginAs, type ErrorBody } from '../helpers/api';
import { truncateAllTables } from '../helpers/db';
import { createOrganization, createRole, createUser, createUserWithRole } from '../helpers/factories';

/**
 * Security review — route authorization enumeration (SECURITY-REVIEW.md, control "every route
 * is authenticated and permission-gated or a documented exception").
 *
 * The routes are read from the module registry itself (the same list `app.ts` mounts), so a new
 * endpoint cannot be added without either carrying `requireAuth` + `requirePermission(...)` or
 * being added — with a reason — to one of the allowlists below. Two independent proofs:
 *
 *  1. structural: the handler chain of every route is inspected;
 *  2. behavioural: every route is called anonymously (→ 401), by a signed-in user whose role
 *     holds no permission at all (→ 403) and by a super admin who still has to change the
 *     password (→ 403 PASSWORD_CHANGE_REQUIRED).
 *
 * Set PRINT_ROUTES=1 to print the enumerated table.
 */

const API_PREFIX = '/api/v1';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type RouteEntry = {
  module: string;
  mount: 'api' | 'root';
  method: Method;
  /** Full path as served, with `:param` placeholders. */
  path: string;
  handlers: RequestHandler[];
};

type RouteLayer = { method?: string; handle: RequestHandler };
type StackLayer = {
  name?: string;
  handle: RequestHandler;
  route?: { path: unknown; stack: RouteLayer[] };
};

const METHODS: readonly Method[] = ['get', 'post', 'put', 'patch', 'delete'];

/** Router-level layers that are not routes (e.g. `router.use(...)`): must not exist — see test. */
const unexpectedLayers: string[] = [];

function enumerateRoutes(): RouteEntry[] {
  const routes: RouteEntry[] = [];
  for (const module of modules) {
    const mount = module.mount ?? 'api';
    const base = `${mount === 'api' ? API_PREFIX : ''}${module.basePath}`;
    const stack = (module.router as Router & { stack: StackLayer[] }).stack;
    for (const layer of stack) {
      if (!layer.route) {
        unexpectedLayers.push(`${module.name}: ${layer.name ?? '<anonymous>'}`);
        continue;
      }
      if (typeof layer.route.path !== 'string') {
        unexpectedLayers.push(`${module.name}: non-string route path`);
        continue;
      }
      const suffix = layer.route.path === '/' ? '' : layer.route.path;
      for (const method of METHODS) {
        const handlers = layer.route.stack
          .filter((entry) => entry.method === method)
          .map((entry) => entry.handle);
        if (handlers.length > 0)
          routes.push({ module: module.name, mount, method, path: `${base}${suffix}`, handlers });
      }
      const other = layer.route.stack.filter((entry) => !METHODS.includes(entry.method as Method));
      if (other.length > 0)
        unexpectedLayers.push(`${module.name}: ${layer.route.path} uses .all()/unknown method`);
    }
  }
  return routes;
}

const ROUTES = enumerateRoutes();
const keyOf = (route: Pick<RouteEntry, 'method' | 'path'>) => `${route.method.toUpperCase()} ${route.path}`;

/** Every closure returned by `requirePermission(...)` shares this source text. */
const PERMISSION_GUARD_SOURCE = requirePermission('dashboard:view').toString();
const isPermissionGuard = (handler: RequestHandler) => handler.toString() === PERMISSION_GUARD_SOURCE;

// ───────────────────────── documented exceptions ─────────────────────────

/** No session required. Each one authenticates by other means or is harmless without a session. */
const PUBLIC: Record<string, string> = {
  'GET /api/v1/auth/csrf': 'issues the CSRF cookie; needed before login',
  'POST /api/v1/auth/login': 'credential check itself; per-IP rate limit + account lockout',
  'POST /api/v1/auth/mfa/verify': 'second login step; authenticated by the signed mfaToken; rate-limited',
  'POST /api/v1/auth/refresh': 'authenticated by the refresh cookie (rotation + reuse detection)',
  'POST /api/v1/auth/logout': 'authenticated by the access or refresh cookie inside the handler',
};

/** `requireSession`: a valid session without the password-change / MFA-enrolment gates. */
const SESSION_ONLY: Record<string, string> = {
  'GET /api/v1/auth/me': 'own profile; a gated user must be able to read why they are gated',
  'POST /api/v1/auth/change-password': 'own password; the way out of PASSWORD_CHANGE_REQUIRED',
  'POST /api/v1/auth/mfa/setup': 'own MFA; the way out of MFA_ENROLLMENT_REQUIRED',
  'POST /api/v1/auth/mfa/enable': 'own MFA; the way out of MFA_ENROLLMENT_REQUIRED',
  'POST /api/v1/auth/mfa/disable': 'own MFA; needs password + current code',
};

/** `requireAuth` without a permission middleware: the service performs the record-level check. */
const AUTH_ONLY: Record<string, { reason: string; zeroPermissionStatus: number[] }> = {
  'GET /api/v1/employees/me': {
    reason: 'own employee record only (principal.employeeId)',
    zeroPermissionStatus: [404],
  },
  'GET /api/v1/employees/:employeeId/shift-assignments': {
    reason: 'own assignments, otherwise employees:read scope is enforced in the service',
    zeroPermissionStatus: [403, 404],
  },
  'DELETE /api/v1/stream-sessions/:sessionId': {
    reason: 'own stream session, otherwise cameras:manage on its camera (service); others get 404',
    zeroPermissionStatus: [404],
  },
};

/** Routes mounted outside /api/v1 (no cookie auth, no CSRF). Any addition must be reviewed. */
const ROOT_ROUTES: Record<string, string> = {
  'GET /health/live': 'liveness probe, static body',
  'GET /health/ready': 'readiness probe (restrict at the reverse proxy)',
  'POST /internal/mediamtx/auth': 'MediaMTX hook; HTTP Basic shared secret; never exposed publicly',
};

const errorCode = (response: { body: unknown }) => (response.body as Partial<ErrorBody>).error?.code;
const concretePath = (path: string) => path.replace(/:[A-Za-z]+/g, () => randomUUID());

beforeEach(async () => {
  await truncateAllTables();
  await resetRateLimiters();
});

describe('route enumeration (structural)', () => {
  const apiRoutes = ROUTES.filter((route) => route.mount === 'api');
  const rootRoutes = ROUTES.filter((route) => route.mount === 'root');

  it('finds every module router and nothing it cannot analyse', () => {
    expect(unexpectedLayers).toEqual([]);
    expect(apiRoutes.length).toBeGreaterThan(60);
    for (const module of modules) {
      expect(ROUTES.some((route) => route.module === module.name)).toBe(true);
    }
    if (process.env.PRINT_ROUTES === '1') {
      const lines = ROUTES.map((route) => {
        const key = keyOf(route);
        const guards = route.handlers.filter(isPermissionGuard).length;
        const auth = route.handlers.includes(requireAuth)
          ? 'requireAuth'
          : route.handlers.includes(requireSession)
            ? 'requireSession'
            : 'none';
        return `${key} | ${auth} | permissionGuards=${guards}`;
      });
      process.stdout.write(`\n${lines.join('\n')}\n`);
    }
  });

  it('only the reviewed routes are mounted outside /api/v1', () => {
    expect(rootRoutes.map(keyOf).sort()).toEqual(Object.keys(ROOT_ROUTES).sort());
  });

  it('every /api/v1 route starts with requireAuth and has a permission guard, or is a documented exception', () => {
    const problems: string[] = [];
    for (const route of apiRoutes) {
      const key = keyOf(route);
      const authIndex = route.handlers.indexOf(requireAuth);
      const guardIndex = route.handlers.findIndex(isPermissionGuard);

      if (key in PUBLIC) {
        if (authIndex !== -1 || route.handlers.includes(requireSession)) {
          problems.push(`${key}: listed as PUBLIC but authenticates — remove it from the allowlist`);
        }
        continue;
      }
      if (key in SESSION_ONLY) {
        if (route.handlers[0] !== requireSession)
          problems.push(`${key}: requireSession must be the first handler`);
        continue;
      }
      if (authIndex !== 0) {
        problems.push(`${key}: requireAuth must be the first handler`);
        continue;
      }
      if (key in AUTH_ONLY) {
        if (guardIndex !== -1) problems.push(`${key}: has a permission guard — remove it from AUTH_ONLY`);
        continue;
      }
      // The guard must sit directly behind requireAuth: before validation, rate limiting,
      // idempotency or any handler can observe the request.
      if (guardIndex !== 1) problems.push(`${key}: requirePermission(...) must directly follow requireAuth`);
    }
    expect(problems).toEqual([]);
  });

  it('the allowlists contain no stale entries', () => {
    const known = new Set(ROUTES.map(keyOf));
    const listed = [
      ...Object.keys(PUBLIC),
      ...Object.keys(SESSION_ONLY),
      ...Object.keys(AUTH_ONLY),
      ...Object.keys(ROOT_ROUTES),
    ];
    expect(listed.filter((key) => !known.has(key))).toEqual([]);
  });
});

describe('route enumeration (behavioural)', () => {
  const apiRoutes = ROUTES.filter((route) => route.mount === 'api');
  const call = (client: ApiClient, route: RouteEntry) => {
    const path = concretePath(route.path);
    return route.method === 'get' || route.method === 'delete'
      ? client.request(route.method, path)
      : client.request(route.method, path).send({});
  };

  it('an anonymous caller gets 401 on every non-public /api/v1 route (CSRF token supplied)', async () => {
    const anonymous = new ApiClient();
    await anonymous.fetchCsrf();
    const problems: string[] = [];
    for (const route of apiRoutes) {
      const key = keyOf(route);
      if (key in PUBLIC) continue;
      const response = await call(anonymous, route);
      if (response.status !== 401 || errorCode(response) !== 'UNAUTHENTICATED') {
        problems.push(`${key} → ${response.status} ${errorCode(response) ?? ''}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('a signed-in user without any permission gets 403 on every permission-gated route', async () => {
    const org = await createOrganization();
    const emptyRole = await createRole(org.organization.id, { permissions: [] });
    const nobody = await createUser(org.organization.id, { grants: [{ roleId: emptyRole.id }] });
    const client = await loginAs(nobody);

    const problems: string[] = [];
    for (const route of apiRoutes) {
      const key = keyOf(route);
      if (key in PUBLIC || key in SESSION_ONLY) continue;
      const response = await call(client, route);
      const exception = AUTH_ONLY[key];
      if (exception) {
        if (!exception.zeroPermissionStatus.includes(response.status)) {
          problems.push(`${key} (AUTH_ONLY) → ${response.status} ${errorCode(response) ?? ''}`);
        }
        continue;
      }
      if (response.status !== 403 || errorCode(response) !== 'FORBIDDEN') {
        problems.push(`${key} → ${response.status} ${errorCode(response) ?? ''}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('a user without any role at all is treated the same way (403, never 500)', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUser(org.organization.id));
    const problems: string[] = [];
    for (const route of apiRoutes) {
      const key = keyOf(route);
      if (key in PUBLIC || key in SESSION_ONLY) continue;
      const response = await call(client, route);
      const allowed = AUTH_ONLY[key]?.zeroPermissionStatus ?? [403];
      if (!allowed.includes(response.status)) problems.push(`${key} → ${response.status}`);
    }
    expect(problems).toEqual([]);
  });

  it('the password-change gate closes every route outside /auth, even for a super admin', async () => {
    const org = await createOrganization();
    const gated = await createUserWithRole(org, 'SUPER_ADMIN', { mustChangePassword: true });
    const client = await loginAs(gated);
    const problems: string[] = [];
    for (const route of apiRoutes) {
      const key = keyOf(route);
      if (key in PUBLIC || key in SESSION_ONLY) continue;
      const response = await call(client, route);
      if (response.status !== 403 || errorCode(response) !== 'PASSWORD_CHANGE_REQUIRED') {
        problems.push(`${key} → ${response.status} ${errorCode(response) ?? ''}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('the MFA-enrolment gate closes every route outside /auth for a privileged user', async () => {
    const org = await createOrganization({ settings: { enforceMfaForPrivilegedRoles: true } });
    const client = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    const problems: string[] = [];
    for (const route of apiRoutes) {
      const key = keyOf(route);
      if (key in PUBLIC || key in SESSION_ONLY) continue;
      const response = await call(client, route);
      if (response.status !== 403 || errorCode(response) !== 'MFA_ENROLLMENT_REQUIRED') {
        problems.push(`${key} → ${response.status} ${errorCode(response) ?? ''}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('mutating routes reject a request without a CSRF token before anything else', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    client.sendCsrfHeader = false;
    const problems: string[] = [];
    for (const route of apiRoutes.filter((entry) => entry.method !== 'get')) {
      const response = await call(client, route);
      if (response.status !== 403 || errorCode(response) !== 'CSRF_FAILED') {
        problems.push(`${keyOf(route)} → ${response.status} ${errorCode(response) ?? ''}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
