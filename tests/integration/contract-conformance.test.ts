import { randomUUID } from 'node:crypto';
import type { Employee, User } from '@prisma/client';
import { authenticator } from 'otplib';
import type supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { DEMO_PASSWORD, runSeed } from '../../prisma/seed';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import { ApiClient, loginAs } from '../helpers/api';
import * as C from '../helpers/contract';
import { ContractCheck, list, single } from '../helpers/contract';
import { prisma } from '../helpers/db';
import { createCamera } from '../helpers/factories';
import { act, at, setClock, useControlledClock } from '../helpers/factories.workforce';

/**
 * Contract conformance (docs/API-CONTRACT.md §2–§7 and §10; cameras/streaming have their own
 * suite). Every operation of those sections is called against the demo seed and its answer is
 * checked against the STRICT shapes of tests/helpers/contract.ts — transcribed from the contract,
 * not from the implementation — together with the documented status and error codes, and the
 * permission / scope each endpoint states.
 *
 * Behaviour in depth (state machine, totals, scope resolvers, …) is covered by the per-module
 * suites; this file guards the wire format the web application was built against.
 */

const ZONE = 'Asia/Kolkata';
const NOW = '2026-12-22 10:30'; // a Tuesday; the seeded history is 1 … 21 December
const TIMEOUT = 180_000;
const API = '/api/v1';

useControlledClock();

type Login = 'superadmin' | 'admin' | 'manager' | 'operator' | 'employee' | 'auditor';
const LOGINS: Login[] = ['superadmin', 'admin', 'manager', 'operator', 'employee', 'auditor'];

type World = {
  users: Record<Login, User>;
  as: Record<Login, ApiClient>;
  employee: (code: string) => Employee;
  site: (name: string) => string;
  department: (name: string) => string;
  shift: (name: string) => string;
  role: (key: string) => string;
};

/** The demo seed at a fixed instant, and a signed-in client for each of the six demo logins. */
async function world(history: 'master-data' | 'with-attendance'): Promise<World> {
  setClock(NOW, ZONE);
  await resetRateLimiters();
  await runSeed(prisma, {
    NODE_ENV: 'development',
    SEED_ATTENDANCE_DAYS: history === 'with-attendance' ? '21' : '0',
  } as NodeJS.ProcessEnv);

  const [users, employees, sites, departments, shifts, roles] = await Promise.all([
    prisma.user.findMany(),
    prisma.employee.findMany(),
    prisma.site.findMany(),
    prisma.department.findMany(),
    prisma.shift.findMany(),
    prisma.role.findMany(),
  ]);
  const find = <T>(rows: T[], test: (row: T) => boolean, what: string): T => {
    const row = rows.find(test);
    if (!row) throw new Error(`Seed fixture not found: ${what}`);
    return row;
  };
  const userOf = (login: Login) => find(users, (user) => user.email === `${login}@demo.local`, login);
  const as = {} as Record<Login, ApiClient>;
  for (const login of LOGINS) as[login] = await loginAs(userOf(login));
  return {
    users: Object.fromEntries(LOGINS.map((login) => [login, userOf(login)])) as Record<Login, User>,
    as,
    employee: (code) => find(employees, (employee) => employee.employeeCode === code, code),
    site: (name) => find(sites, (site) => site.name === name, name).id,
    department: (name) => find(departments, (department) => department.name === name, name).id,
    shift: (name) => find(shifts, (shift) => shift.name === name, name).id,
    role: (key) => find(roles, (role) => role.key === key, key).id,
  };
}

const data = <T>(response: supertest.Response): T => (response.body as { data: T }).data;
const instant = (local: string) => at(local, ZONE).toISOString();
const setCookieLine = (response: supertest.Response, name: string): string => {
  const header = response.headers['set-cookie'] as unknown as string[] | string | undefined;
  const lines = header === undefined ? [] : Array.isArray(header) ? header : [header];
  return lines.find((line) => line.startsWith(`${name}=`)) ?? '';
};

describe('API contract conformance', () => {
  it('the checker itself reports extra, missing, mistyped and wrongly nullable fields', () => {
    const contract = new ContractCheck();
    const site = {
      id: randomUUID(),
      name: 'HQ',
      address: null,
      timezone: null,
      status: 'ACTIVE',
      createdAt: '2026-12-22T05:00:00.000Z',
      updatedAt: '2026-12-22T05:00:00.000Z',
    };
    contract.shape('ok', list(C.Site), {
      data: [site],
      meta: { page: 1, pageSize: 25, total: 1, totalPages: 1 },
    });
    expect(contract.problems.size).toBe(0);
    const { address: _address, ...withoutAddress } = site;
    contract.shape('extra', single(C.Site), { data: { ...site, organizationId: randomUUID() } });
    contract.shape('missing', single(C.Site), { data: withoutAddress });
    contract.shape('type', single(C.Site), { data: { ...site, createdAt: '2026-12-22 05:00' } });
    contract.shape('null', single(C.Site), { data: { ...site, name: null } });
    contract.shape('enum', single(C.Site), { data: { ...site, status: 'DELETED' } });
    contract.shape('envelope', list(C.Site), { data: [site] });
    expect([...contract.problems].map((problem) => problem.split(':')[0])).toEqual([
      'extra',
      'missing',
      'type',
      'null',
      'enum',
      'envelope',
    ]);
    expect(() => contract.assertClean()).toThrow(/Contract deviations/);
  });

  it(
    '§2 authentication, session and CSRF',
    async () => {
      const contract = new ContractCheck();
      await world('master-data');
      const browser = new ApiClient();

      // GET /auth/csrf — public, issues the readable CSRF cookie.
      const csrf = await browser.get(`${API}/auth/csrf`);
      contract.response('GET /auth/csrf', csrf, 200, single(C.CsrfToken));
      const csrfCookie = setCookieLine(csrf, 'cctv_csrf');
      expect(csrfCookie).toMatch(/Path=\/(;|$)/);
      expect(csrfCookie).toMatch(/SameSite=Lax/i);
      expect(csrfCookie).not.toMatch(/HttpOnly/i);
      expect(decodeURIComponent(csrfCookie.split(';')[0]!.split('=')[1]!)).toBe(
        data<{ csrfToken: string }>(csrf).csrfToken,
      );

      // POST /auth/login
      browser.sendCsrfHeader = false;
      contract.error(
        'POST /auth/login without X-CSRF-Token',
        await browser.post(`${API}/auth/login`, { email: 'employee@demo.local', password: DEMO_PASSWORD }),
        403,
        'CSRF_FAILED',
      );
      browser.sendCsrfHeader = true;
      const invalid = contract.error(
        'POST /auth/login with an invalid body',
        await browser.post(`${API}/auth/login`, { email: 'not-an-email', password: DEMO_PASSWORD }),
        400,
        'VALIDATION_ERROR',
      );
      expect(invalid.error.details).toEqual([expect.objectContaining({ path: 'email' })]);
      contract.error(
        'POST /auth/login with an unknown property',
        await browser.post(`${API}/auth/login`, {
          email: 'employee@demo.local',
          password: DEMO_PASSWORD,
          remember: true,
        }),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'POST /auth/login with a wrong password',
        await browser.post(`${API}/auth/login`, { email: 'employee@demo.local', password: 'wrong-password' }),
        401,
        'INVALID_CREDENTIALS',
      );
      const login = await browser.post(`${API}/auth/login`, {
        email: 'employee@demo.local',
        password: DEMO_PASSWORD,
      });
      contract.response('POST /auth/login', login, 200, single(C.SessionUser));
      const access = setCookieLine(login, 'cctv_at');
      const refresh = setCookieLine(login, 'cctv_rt');
      expect(access).toMatch(/HttpOnly/i);
      expect(access).toMatch(/SameSite=Lax/i);
      expect(access).toMatch(/Path=\/(;|$)/);
      expect(access).toMatch(/Max-Age=(899|900)(;|$)/); // 15 minutes
      expect(refresh).toMatch(/HttpOnly/i);
      expect(refresh).toMatch(/SameSite=Lax/i);
      expect(refresh).toMatch(/Path=\/api\/v1\/auth(;|$)/);
      expect(refresh).toMatch(/Max-Age=(604799|604800)(;|$)/); // 7 days

      // GET /auth/me — with and without a linked employee record.
      const me = await browser.get(`${API}/auth/me`);
      contract.response('GET /auth/me (employee)', me, 200, single(C.Me));
      expect(data<{ employee: unknown; permissions: string[] }>(me)).toMatchObject({
        employee: { employeeCode: 'EMP-0002' },
        permissions: ['attendance:self'],
      });
      contract.error(
        'GET /auth/me without a session',
        await new ApiClient().get(`${API}/auth/me`),
        401,
        'UNAUTHENTICATED',
      );

      // POST /auth/refresh — rotates the refresh cookie.
      const refreshed = await browser.post(`${API}/auth/refresh`);
      contract.response('POST /auth/refresh', refreshed, 200, single(C.SessionUser));
      expect(setCookieLine(refreshed, 'cctv_rt').split(';')[0]).not.toBe(refresh.split(';')[0]);
      const stranger = new ApiClient();
      await stranger.fetchCsrf();
      contract.error(
        'POST /auth/refresh without a refresh cookie',
        await stranger.post(`${API}/auth/refresh`),
        401,
        'UNAUTHENTICATED',
      );

      // POST /auth/change-password — 204, revokes the other sessions.
      const otherTab = new ApiClient();
      await otherTab.login('employee@demo.local', DEMO_PASSWORD);
      contract.error(
        'POST /auth/change-password with a wrong current password',
        await browser.post(`${API}/auth/change-password`, {
          currentPassword: 'wrong-password',
          newPassword: 'A-New-Passphrase-42',
        }),
        401,
        'INVALID_CREDENTIALS',
      );
      contract.error(
        'POST /auth/change-password with a short new password',
        await browser.post(`${API}/auth/change-password`, {
          currentPassword: DEMO_PASSWORD,
          newPassword: 'short',
        }),
        400,
        'VALIDATION_ERROR',
      );
      contract.response(
        'POST /auth/change-password',
        await browser.post(`${API}/auth/change-password`, {
          currentPassword: DEMO_PASSWORD,
          newPassword: 'A-New-Passphrase-42',
        }),
        204,
      );
      contract.error(
        'GET /auth/me on a session revoked by change-password',
        await otherTab.get(`${API}/auth/me`),
        401,
        'SESSION_REVOKED',
      );
      contract.response(
        'GET /auth/me after change-password',
        await browser.get(`${API}/auth/me`),
        200,
        single(C.Me),
      );

      // MFA: setup → enable → login challenge → verify → disable.
      const setup = await browser.post(`${API}/auth/mfa/setup`);
      contract.response('POST /auth/mfa/setup', setup, 200, single(C.MfaSetup));
      const { secret } = data<{ secret: string }>(setup);
      contract.error(
        'POST /auth/mfa/enable with a malformed code',
        await browser.post(`${API}/auth/mfa/enable`, { code: '12ab' }),
        400,
        'VALIDATION_ERROR',
      );
      contract.response(
        'POST /auth/mfa/enable',
        await browser.post(`${API}/auth/mfa/enable`, { code: authenticator.generate(secret) }),
        204,
      );

      const second = new ApiClient();
      const challenge = await second.login('employee@demo.local', 'A-New-Passphrase-42');
      contract.response('POST /auth/login (MFA enabled)', challenge, 200, single(C.MfaChallenge));
      expect(setCookieLine(challenge, 'cctv_at')).toBe('');
      const { mfaToken } = data<{ mfaToken: string }>(challenge);
      contract.error(
        'POST /auth/mfa/verify with a bad token',
        await second.post(`${API}/auth/mfa/verify`, {
          mfaToken: 'garbage',
          code: authenticator.generate(secret),
        }),
        401,
        'INVALID_CREDENTIALS',
      );
      const verified = await second.post(`${API}/auth/mfa/verify`, {
        mfaToken,
        code: authenticator.generate(secret),
      });
      contract.response('POST /auth/mfa/verify', verified, 200, single(C.SessionUser));
      expect(data<{ user: { mfaEnabled: boolean } }>(verified).user.mfaEnabled).toBe(true);
      contract.response(
        'POST /auth/mfa/disable',
        await second.post(`${API}/auth/mfa/disable`, {
          password: 'A-New-Passphrase-42',
          code: authenticator.generate(secret),
        }),
        204,
      );

      // POST /auth/logout — 204, clears the cookies, the session is gone.
      const loggedOut = await second.post(`${API}/auth/logout`);
      contract.response('POST /auth/logout', loggedOut, 204);
      expect(second.cookie('cctv_at')).toBeUndefined();
      expect(second.cookie('cctv_rt')).toBeUndefined();
      contract.error('GET /auth/me after logout', await second.get(`${API}/auth/me`), 401, 'UNAUTHENTICATED');

      // Lockout: the 5th consecutive failure locks the account — it and every later attempt (even
      // with the right password) answer 423 with details[0].retryAfterSeconds.
      await resetRateLimiters();
      const attacker = new ApiClient();
      for (let attempt = 1; attempt < 5; attempt += 1) {
        expect((await attacker.login('auditor@demo.local', 'wrong-password')).status).toBe(401);
      }
      contract.error(
        'POST /auth/login, 5th consecutive failure',
        await attacker.login('auditor@demo.local', 'wrong-password'),
        423,
        'ACCOUNT_LOCKED',
      );
      const locked = contract.error(
        'POST /auth/login on a locked account',
        await attacker.login('auditor@demo.local', DEMO_PASSWORD),
        423,
        'ACCOUNT_LOCKED',
      );
      expect(locked.error.details[0]).toEqual({ retryAfterSeconds: expect.any(Number) });

      // Rate limiting: RATE_LIMIT_LOGIN_MAX attempts per IP and window, then 429 with Retry-After.
      await resetRateLimiters();
      for (let attempt = 0; attempt < Number(process.env.RATE_LIMIT_LOGIN_MAX); attempt += 1) {
        await attacker.post(`${API}/auth/login`, {
          email: `ghost${attempt}@nowhere.test`,
          password: 'whatever-123',
        });
      }
      const limitedResponse = await attacker.post(`${API}/auth/login`, {
        email: 'ghost@nowhere.test',
        password: 'whatever-123',
      });
      const limited = contract.error(
        'POST /auth/login over the rate limit',
        limitedResponse,
        429,
        'RATE_LIMITED',
      );
      expect(Number(limitedResponse.headers['retry-after'])).toBeGreaterThan(0);
      expect(limited.error.details[0]).toEqual({ retryAfterSeconds: expect.any(Number) });
      await resetRateLimiters();

      // Unknown routes answer with the same envelope.
      contract.error('GET /api/v1/nope', await browser.get(`${API}/nope`), 404, 'NOT_FOUND');
      contract.assertClean();
    },
    TIMEOUT,
  );

  it(
    '§4 organization, sites, users, roles, permissions',
    async () => {
      const contract = new ContractCheck();
      const w = await world('master-data');
      const root = w.as.superadmin;
      const unknown = randomUUID();

      // ── organization ──
      contract.response(
        'GET /organization',
        await root.get(`${API}/organization`),
        200,
        single(C.Organization),
      );
      const patchedOrg = await root.patch(`${API}/organization`, {
        name: 'Demo Security Co',
        timezone: 'Asia/Kolkata',
        settings: { defaultLateGraceMinutes: 12 },
      });
      contract.response('PATCH /organization', patchedOrg, 200, single(C.Organization));
      expect(data<{ settings: object }>(patchedOrg).settings).toMatchObject({
        defaultLateGraceMinutes: 12,
        auditRetentionDays: 365, // a partial `settings` keeps the other keys
      });
      const badSetting = contract.error(
        'PATCH /organization with an invalid nested field',
        await root.patch(`${API}/organization`, { settings: { auditRetentionDays: 1 } }),
        400,
        'VALIDATION_ERROR',
      );
      expect(badSetting.error.details[0]).toMatchObject({ path: 'settings.auditRetentionDays' });
      contract.error(
        'PATCH /organization as ADMIN (no settings:manage)',
        await w.as.admin.patch(`${API}/organization`, { name: 'X' }),
        403,
        'FORBIDDEN',
      );

      // ── sites ──
      contract.response(
        'GET /sites',
        await root.get(`${API}/sites?status=ACTIVE&q=office&sort=name:asc`),
        200,
        list(C.Site),
      );
      const createdSite = await root.post(`${API}/sites`, {
        name: 'Depot',
        address: '7 Ring Road',
        timezone: 'Asia/Dubai',
      });
      contract.response('POST /sites', createdSite, 201, single(C.Site));
      const siteId = data<{ id: string }>(createdSite).id;
      contract.response('GET /sites/:siteId', await root.get(`${API}/sites/${siteId}`), 200, single(C.Site));
      const archivedSite = await root.patch(`${API}/sites/${siteId}`, {
        name: 'Depot East',
        address: null,
        timezone: null,
        status: 'ARCHIVED',
      });
      contract.response('PATCH /sites/:siteId', archivedSite, 200, single(C.Site));
      expect(data(archivedSite)).toMatchObject({ address: null, timezone: null, status: 'ARCHIVED' });
      contract.error(
        'GET /sites/:siteId (unknown)',
        await root.get(`${API}/sites/${unknown}`),
        404,
        'NOT_FOUND',
      );
      const dupSite = contract.error(
        'POST /sites with a duplicate name',
        await root.post(`${API}/sites`, { name: 'Head Office' }),
        409,
        'CONFLICT',
      );
      expect(dupSite.error.details).toEqual([expect.objectContaining({ path: 'name' })]);
      // §9a: a site-limited caller only sees their sites.
      const operatorSites = await w.as.operator.get(`${API}/sites`);
      contract.response('GET /sites (site-limited operator)', operatorSites, 200, list(C.Site));
      expect(data<Array<{ name: string }>>(operatorSites).map((site) => site.name)).toEqual(['Head Office']);

      // ── roles and permissions ──
      const roles = await root.get(`${API}/roles?pageSize=100`);
      contract.response('GET /roles', roles, 200, list(C.Role));
      expect(
        data<Array<{ key: string }>>(roles)
          .map((role) => role.key)
          .sort(),
      ).toEqual(['ADMIN', 'AUDITOR', 'EMPLOYEE', 'MANAGER', 'SECURITY_OPERATOR', 'SUPER_ADMIN']);
      const createdRole = await root.post(`${API}/roles`, {
        name: 'Site Lead',
        description: 'Reads the team',
        dataScope: 'TEAM',
        isPrivileged: false,
        permissions: ['employees:read', 'attendance:read'],
      });
      contract.response('POST /roles', createdRole, 201, single(C.Role));
      const roleId = data<{ id: string }>(createdRole).id;
      expect(data(createdRole)).toMatchObject({ key: null, isSystem: false, userCount: 0 });
      contract.response('GET /roles/:roleId', await root.get(`${API}/roles/${roleId}`), 200, single(C.Role));
      contract.response(
        'PATCH /roles/:roleId',
        await root.patch(`${API}/roles/${roleId}`, { description: null, permissions: ['employees:read'] }),
        200,
        single(C.Role),
      );
      contract.error(
        'PATCH /roles/:roleId (system role)',
        await root.patch(`${API}/roles/${w.role('MANAGER')}`, { name: 'Boss' }),
        409,
        'CONFLICT',
      );
      contract.error(
        'DELETE /roles/:roleId (system role)',
        await root.delete(`${API}/roles/${w.role('MANAGER')}`),
        409,
        'CONFLICT',
      );
      contract.error(
        'POST /roles as ADMIN (no roles:manage)',
        await w.as.admin.post(`${API}/roles`, { name: 'R', dataScope: 'SELF', permissions: [] }),
        403,
        'FORBIDDEN',
      );
      const permissions = await root.get(`${API}/permissions`);
      contract.response('GET /permissions', permissions, 200, single(C.Permission.array())); // unpaginated
      expect(data<unknown[]>(permissions)).toHaveLength(25);

      // ── users ──
      contract.response(
        'GET /users',
        await root.get(`${API}/users?q=demo&status=ACTIVE&roleId=${w.role('EMPLOYEE')}`),
        200,
        list(C.User),
      );
      const allUsers = await root.get(`${API}/users?pageSize=100`);
      contract.response('GET /users (all)', allUsers, 200, list(C.User));
      const spare = await prisma.employee.findFirstOrThrow({ where: { employeeCode: 'EMP-0004' } });
      const createdUser = await root.post(`${API}/users`, {
        email: 'Priya.Nair@demo.local',
        fullName: 'Priya Nair',
        password: 'Initial-Passphrase-1',
        roles: [
          { roleId, siteId: w.site('Head Office') },
          { roleId: w.role('EMPLOYEE'), siteId: null },
        ],
        employeeId: spare.id,
      });
      contract.response('POST /users', createdUser, 201, single(C.User));
      const userId = data<{ id: string }>(createdUser).id;
      expect(data(createdUser)).toMatchObject({
        email: 'priya.nair@demo.local',
        mustChangePassword: true,
        lastLoginAt: null,
        employee: { employeeCode: 'EMP-0004' },
      });
      contract.response('GET /users/:userId', await root.get(`${API}/users/${userId}`), 200, single(C.User));
      // mustChangePassword: only /auth/* until the password is changed.
      const newcomer = await loginAs({ id: userId, organizationId: w.users.superadmin.organizationId });
      contract.error(
        'any non-auth endpoint while mustChangePassword is set',
        await newcomer.get(`${API}/attendance/me/today`),
        403,
        'PASSWORD_CHANGE_REQUIRED',
      );
      const newcomerMe = await newcomer.get(`${API}/auth/me`);
      contract.response('GET /auth/me while mustChangePassword is set', newcomerMe, 200, single(C.Me));
      expect(data(newcomerMe)).toMatchObject({ mustChangePassword: true });
      const patchedUser = await root.patch(`${API}/users/${userId}`, {
        fullName: 'Priya N.',
        status: 'DISABLED',
        roles: [{ roleId: w.role('EMPLOYEE'), siteId: null }],
        employeeId: null,
      });
      contract.response('PATCH /users/:userId', patchedUser, 200, single(C.User));
      expect(data(patchedUser)).toMatchObject({ status: 'DISABLED', employee: null });
      // §9a — a disabled user: the existing session is revoked, a login is refused like a bad password.
      contract.error(
        'a request on the session of a disabled user',
        await newcomer.get(`${API}/auth/me`),
        401,
        'SESSION_REVOKED',
      );
      contract.error(
        'POST /auth/login as a disabled user',
        await new ApiClient().login('priya.nair@demo.local', 'Initial-Passphrase-1'),
        401,
        'INVALID_CREDENTIALS',
      );
      contract.response(
        'POST /users/:userId/reset-password',
        await root.post(`${API}/users/${userId}/reset-password`, { newPassword: 'Another-Passphrase-2' }),
        204,
      );
      contract.response(
        'POST /users/:userId/reset-mfa',
        await root.post(`${API}/users/${userId}/reset-mfa`),
        204,
      );
      contract.response(
        'POST /users/:userId/revoke-sessions',
        await root.post(`${API}/users/${userId}/revoke-sessions`),
        204,
      );

      const dupUser = contract.error(
        'POST /users with a duplicate e-mail',
        await root.post(`${API}/users`, {
          email: 'admin@demo.local',
          fullName: 'Twin',
          password: 'Initial-Passphrase-1',
          roles: [],
        }),
        409,
        'CONFLICT',
      );
      expect(dupUser.error.details).toEqual([expect.objectContaining({ path: 'email' })]);
      const badRole = contract.error(
        'POST /users with an unknown roleId in the body',
        await root.post(`${API}/users`, {
          email: 'x@demo.local',
          fullName: 'X',
          password: 'Initial-Passphrase-1',
          roles: [{ roleId: unknown, siteId: null }],
        }),
        422,
        'UNPROCESSABLE',
      );
      expect(badRole.error.details).toEqual([expect.objectContaining({ path: 'roles.0.roleId' })]);
      contract.error(
        'GET /users/:userId (unknown)',
        await root.get(`${API}/users/${unknown}`),
        404,
        'NOT_FOUND',
      );
      contract.error(
        'PATCH /users/:userId disabling yourself',
        await root.patch(`${API}/users/${w.users.superadmin.id}`, { status: 'DISABLED' }),
        409,
        'CONFLICT',
      );
      contract.error(
        'PATCH /users/:userId removing the last SUPER_ADMIN grant',
        await root.patch(`${API}/users/${w.users.superadmin.id}`, { roles: [] }),
        409,
        'CONFLICT',
      );
      contract.error(
        'POST /users/:userId/reset-password on yourself',
        await root.post(`${API}/users/${w.users.superadmin.id}/reset-password`, {
          newPassword: 'Another-Passphrase-2',
        }),
        409,
        'CONFLICT',
      );
      // §9a privilege ceiling: an ADMIN cannot hand out SUPER_ADMIN.
      contract.error(
        'PATCH /users/:userId granting more than the caller holds',
        await w.as.admin.patch(`${API}/users/${w.users.auditor.id}`, {
          roles: [{ roleId: w.role('SUPER_ADMIN'), siteId: null }],
        }),
        403,
        'FORBIDDEN',
      );
      // Changing roles revokes the user's sessions.
      contract.response(
        'PATCH /users/:userId (roles)',
        await root.patch(`${API}/users/${w.users.auditor.id}`, {
          roles: [{ roleId: w.role('AUDITOR'), siteId: w.site('Warehouse') }],
        }),
        200,
        single(C.User),
      );
      contract.error(
        'a request on a session revoked by a role change',
        await w.as.auditor.get(`${API}/auth/me`),
        401,
        'SESSION_REVOKED',
      );

      // A role with users cannot be deleted; without users it can.
      await root.patch(`${API}/users/${userId}`, { roles: [{ roleId, siteId: null }] }).expect(200);
      contract.error(
        'DELETE /roles/:roleId with users assigned',
        await root.delete(`${API}/roles/${roleId}`),
        409,
        'CONFLICT',
      );
      await root.patch(`${API}/users/${userId}`, { roles: [] }).expect(200);
      contract.response('DELETE /roles/:roleId', await root.delete(`${API}/roles/${roleId}`), 204);
      contract.error(
        'GET /roles/:roleId (deleted)',
        await root.get(`${API}/roles/${roleId}`),
        404,
        'NOT_FOUND',
      );

      // Organization-enforced MFA: privileged users without MFA are held to /auth/* until enrolled.
      await root
        .patch(`${API}/organization`, { settings: { enforceMfaForPrivilegedRoles: true } })
        .expect(200);
      contract.error(
        'any non-auth endpoint while MFA enrollment is required',
        await w.as.admin.get(`${API}/sites`),
        403,
        'MFA_ENROLLMENT_REQUIRED',
      );
      const adminMe = await w.as.admin.get(`${API}/auth/me`);
      contract.response('GET /auth/me while MFA enrollment is required', adminMe, 200, single(C.Me));
      expect(data(adminMe)).toMatchObject({ mfaEnrollmentRequired: true, mfaEnabled: false });
      const managerMe = await w.as.manager.get(`${API}/auth/me`); // not a privileged role
      expect(data(managerMe)).toMatchObject({ mfaEnrollmentRequired: false });
      contract.assertClean();
    },
    TIMEOUT,
  );

  it(
    '§5 departments, employees, shifts',
    async () => {
      const contract = new ContractCheck();
      const w = await world('master-data');
      const admin = w.as.admin;
      const unknown = randomUUID();

      // ── departments ──
      const departments = await admin.get(`${API}/departments`);
      contract.response('GET /departments', departments, 200, list(C.Department));
      expect((departments.body as { meta: object }).meta).toEqual({
        page: 1,
        pageSize: 20,
        total: 4,
        totalPages: 1,
      }); // §1 defaults
      const byName = new Map(
        data<Array<{ name: string; employeeCount: number; manager: unknown }>>(departments).map((d) => [
          d.name,
          d,
        ]),
      );
      expect(byName.get('Operations')).toMatchObject({
        employeeCount: 3,
        manager: { firstName: 'Demo', lastName: 'Manager' },
      });
      expect(byName.get('Administration')).toMatchObject({ employeeCount: 0, manager: null }); // its only member is INACTIVE
      contract.response(
        'GET /departments (filters)',
        await admin.get(
          `${API}/departments?q=ware&status=ACTIVE&siteId=${w.site('Warehouse')}&sort=name:desc`,
        ),
        200,
        list(C.Department),
      );
      const createdDepartment = await admin.post(`${API}/departments`, {
        name: 'Maintenance',
        description: 'Site upkeep',
        siteId: w.site('Warehouse'),
        managerEmployeeId: w.employee('EMP-0009').id,
      });
      contract.response('POST /departments', createdDepartment, 201, single(C.Department));
      const departmentId = data<{ id: string }>(createdDepartment).id;
      contract.response(
        'GET /departments/:departmentId',
        await admin.get(`${API}/departments/${departmentId}`),
        200,
        single(C.Department),
      );
      contract.response(
        'PATCH /departments/:departmentId',
        await admin.patch(`${API}/departments/${departmentId}`, {
          name: 'Facilities',
          description: null,
          siteId: null,
          managerEmployeeId: null,
        }),
        200,
        single(C.Department),
      );
      contract.response(
        'DELETE /departments/:departmentId',
        await admin.delete(`${API}/departments/${departmentId}`),
        204,
      );
      const restored = await admin.patch(`${API}/departments/${departmentId}`, { status: 'ACTIVE' });
      contract.response('PATCH /departments/:departmentId (restore)', restored, 200, single(C.Department));
      expect(data(restored)).toMatchObject({ status: 'ACTIVE' });
      contract.error(
        'DELETE /departments/:departmentId with active employees',
        await admin.delete(`${API}/departments/${w.department('Security')}`),
        409,
        'CONFLICT',
      );
      const dupDepartment = contract.error(
        'POST /departments with a duplicate name',
        await admin.post(`${API}/departments`, { name: 'Security' }),
        409,
        'CONFLICT',
      );
      expect(dupDepartment.error.details).toEqual([expect.objectContaining({ path: 'name' })]);
      const badManager = contract.error(
        'POST /departments with an unknown managerEmployeeId',
        await admin.post(`${API}/departments`, { name: 'Ghosts', managerEmployeeId: unknown }),
        422,
        'UNPROCESSABLE',
      );
      expect(badManager.error.details).toEqual([expect.objectContaining({ path: 'managerEmployeeId' })]);
      contract.error(
        'GET /departments/:departmentId (unknown)',
        await admin.get(`${API}/departments/${unknown}`),
        404,
        'NOT_FOUND',
      );
      contract.error(
        'POST /departments as MANAGER',
        await w.as.manager.post(`${API}/departments`, { name: 'Mine' }),
        403,
        'FORBIDDEN',
      );

      // ── shifts ──
      const shifts = await admin.get(`${API}/shifts?status=ACTIVE`);
      contract.response('GET /shifts', shifts, 200, list(C.Shift));
      const shiftRows = new Map(data<Array<{ name: string }>>(shifts).map((shift) => [shift.name, shift]));
      expect(shiftRows.get('Day Shift')).toMatchObject({
        isOvernight: false,
        scheduledMinutes: 540,
        assignedEmployeeCount: 7,
        breakPolicy: { paidBreakTypes: ['REST'], paidBreakMinutesCap: 30 },
      });
      expect(shiftRows.get('Night Shift')).toMatchObject({
        isOvernight: true,
        scheduledMinutes: 480,
        assignedEmployeeCount: 1,
      });
      contract.response('GET /shifts (search)', await admin.get(`${API}/shifts?q=night`), 200, list(C.Shift));
      const createdShift = await admin.post(`${API}/shifts`, {
        name: 'Evening Shift',
        startLocalTime: '14:00',
        endLocalTime: '22:00',
        workDays: [6, 7],
        lateGraceMinutes: 5,
        breakPolicy: { paidBreakTypes: ['MEAL', 'OTHER'], paidBreakMinutesCap: null },
      });
      contract.response('POST /shifts', createdShift, 201, single(C.Shift));
      const shiftId = data<{ id: string }>(createdShift).id;
      const minimalShift = await admin.post(`${API}/shifts`, {
        name: 'Weekend Cover',
        startLocalTime: '23:00',
        endLocalTime: '07:00',
        workDays: [6],
      });
      contract.response('POST /shifts (defaults)', minimalShift, 201, single(C.Shift));
      expect(data(minimalShift)).toMatchObject({
        isOvernight: true,
        scheduledMinutes: 480,
        assignedEmployeeCount: 0,
        status: 'ACTIVE',
      });
      contract.response(
        'GET /shifts/:shiftId',
        await admin.get(`${API}/shifts/${shiftId}`),
        200,
        single(C.Shift),
      );
      contract.response(
        'PATCH /shifts/:shiftId',
        await admin.patch(`${API}/shifts/${shiftId}`, { endLocalTime: '23:00', workDays: [5, 6, 7] }),
        200,
        single(C.Shift),
      );
      contract.error(
        'POST /shifts with a malformed time',
        await admin.post(`${API}/shifts`, {
          name: 'Bad',
          startLocalTime: '9am',
          endLocalTime: '18:00',
          workDays: [1],
        }),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'DELETE /shifts/:shiftId with current assignments',
        await admin.delete(`${API}/shifts/${w.shift('Day Shift')}`),
        409,
        'CONFLICT',
      );
      contract.error(
        'GET /shifts/:shiftId (unknown)',
        await admin.get(`${API}/shifts/${unknown}`),
        404,
        'NOT_FOUND',
      );

      // ── employees ──
      const employees = await admin.get(`${API}/employees?pageSize=100`);
      contract.response('GET /employees', employees, 200, list(C.Employee));
      const employeeRows =
        data<Array<{ employeeCode: string; currentShift: { name: string } | null; user: unknown }>>(
          employees,
        );
      expect(employeeRows.map((row) => row.employeeCode)).toEqual(
        Array.from({ length: 14 }, (_, index) => `EMP-${String(index + 1).padStart(4, '0')}`),
      );
      expect(employeeRows.find((row) => row.employeeCode === 'EMP-0008')?.currentShift?.name).toBe(
        'Night Shift',
      );
      expect(employeeRows.find((row) => row.employeeCode === 'EMP-0012')).toMatchObject({
        currentShift: null,
        user: null,
      });
      expect(employeeRows.find((row) => row.employeeCode === 'EMP-0002')).toMatchObject({
        user: { email: 'employee@demo.local', status: 'ACTIVE' },
      });
      for (const query of [
        'q=nair',
        'q=EMP-0004',
        'q=priya.nair%40demo.local',
        'status=INACTIVE',
        `departmentId=${w.department('Security')}`,
        `siteId=${w.site('Warehouse')}`,
        `managerId=${w.employee('EMP-0001').id}`,
        'sort=lastName:desc',
        'sort=createdAt:asc',
        'sort=employeeCode:desc&page=2&pageSize=5',
      ]) {
        const filtered = await admin.get(`${API}/employees?${query}`);
        contract.response(`GET /employees?${query}`, filtered, 200, list(C.Employee));
        if (!query.startsWith('sort=')) expect(data<unknown[]>(filtered).length, query).toBeGreaterThan(0);
      }
      contract.error(
        'GET /employees with a sort field outside the allowlist',
        await admin.get(`${API}/employees?sort=phone:asc`),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'GET /employees with pageSize over 100',
        await admin.get(`${API}/employees?pageSize=101`),
        400,
        'VALIDATION_ERROR',
      );

      const createdEmployee = await admin.post(`${API}/employees`, {
        employeeCode: 'EMP-0100',
        firstName: 'Nisha',
        lastName: 'Pillai',
        email: 'Nisha.Pillai@demo.local',
        phone: '+91 22 5550 0199',
        jobTitle: 'Receptionist',
        departmentId: w.department('Administration'),
        managerId: w.employee('EMP-0001').id,
        siteId: w.site('Head Office'),
        hireDate: '2026-12-01',
        status: 'ACTIVE',
      });
      contract.response('POST /employees', createdEmployee, 201, single(C.Employee));
      const employeeId = data<{ id: string }>(createdEmployee).id;
      expect(data(createdEmployee)).toMatchObject({
        hireDate: '2026-12-01',
        terminationDate: null,
        department: { name: 'Administration' },
        manager: { firstName: 'Demo', lastName: 'Manager' },
        site: { name: 'Head Office' },
        user: null,
        currentShift: null,
      });
      contract.response(
        'POST /employees (required fields only)',
        await admin.post(`${API}/employees`, { employeeCode: 'EMP-0101', firstName: 'Om', lastName: 'Rao' }),
        201,
        single(C.Employee),
      );
      contract.response(
        'GET /employees/:employeeId',
        await admin.get(`${API}/employees/${employeeId}`),
        200,
        single(C.Employee),
      );
      const linked = await admin.patch(`${API}/employees/${employeeId}`, {
        jobTitle: null,
        phone: null,
        departmentId: null,
        status: 'TERMINATED',
        terminationDate: '2026-12-20',
        userId: w.users.auditor.id,
      });
      contract.response('PATCH /employees/:employeeId', linked, 200, single(C.Employee));
      expect(data(linked)).toMatchObject({
        status: 'TERMINATED',
        terminationDate: '2026-12-20',
        department: null,
        user: { email: 'auditor@demo.local' },
      });
      const unlinked = await admin.patch(`${API}/employees/${employeeId}`, { userId: null });
      contract.response('PATCH /employees/:employeeId (unlink login)', unlinked, 200, single(C.Employee));
      expect(data(unlinked)).toMatchObject({ userId: null, user: null });

      const dupCode = contract.error(
        'POST /employees with a duplicate code',
        await admin.post(`${API}/employees`, { employeeCode: 'EMP-0002', firstName: 'A', lastName: 'B' }),
        409,
        'CONFLICT',
      );
      expect(dupCode.error.details).toEqual([expect.objectContaining({ path: 'employeeCode' })]);
      const badRef = contract.error(
        'POST /employees with an unknown departmentId',
        await admin.post(`${API}/employees`, {
          employeeCode: 'EMP-0102',
          firstName: 'A',
          lastName: 'B',
          departmentId: unknown,
        }),
        422,
        'UNPROCESSABLE',
      );
      expect(badRef.error.details).toEqual([expect.objectContaining({ path: 'departmentId' })]);
      contract.error(
        'POST /employees with an unknown property',
        await admin.post(`${API}/employees`, {
          employeeCode: 'EMP-0103',
          firstName: 'A',
          lastName: 'B',
          salary: 1,
        }),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'GET /employees/:employeeId (unknown)',
        await admin.get(`${API}/employees/${unknown}`),
        404,
        'NOT_FOUND',
      );
      contract.error(
        'GET /employees/:employeeId (malformed id)',
        await admin.get(`${API}/employees/not-a-uuid`),
        400,
        'VALIDATION_ERROR',
      );

      // GET /employees/me — any session with a linked employee; 404 without one.
      const own = await w.as.employee.get(`${API}/employees/me`);
      contract.response('GET /employees/me', own, 200, single(C.Employee));
      expect(data(own)).toMatchObject({
        employeeCode: 'EMP-0002',
        currentShift: { name: 'Day Shift' },
        manager: { lastName: 'Manager' },
      });
      contract.error(
        'GET /employees/me without an employee record',
        await admin.get(`${API}/employees/me`),
        404,
        'NOT_FOUND',
      );

      // Scope: TEAM = own record, direct reports and the managed department; anything else is a 404.
      const team = await w.as.manager.get(`${API}/employees?pageSize=100`);
      contract.response('GET /employees (TEAM scope)', team, 200, list(C.Employee));
      expect(data<Array<{ employeeCode: string }>>(team).map((row) => row.employeeCode)).toEqual([
        'EMP-0001',
        'EMP-0002',
        'EMP-0003',
        'EMP-0004',
        'EMP-0005',
        'EMP-0006',
        'EMP-0100', // created above with the manager as its managerId
      ]);
      contract.error(
        'GET /employees/:employeeId outside the TEAM scope',
        await w.as.manager.get(`${API}/employees/${w.employee('EMP-0010').id}`),
        404,
        'NOT_FOUND',
      );
      contract.error(
        'GET /employees as EMPLOYEE',
        await w.as.employee.get(`${API}/employees`),
        403,
        'FORBIDDEN',
      );
      contract.error(
        'PATCH /employees/:employeeId as MANAGER',
        await w.as.manager.patch(`${API}/employees/${w.employee('EMP-0002').id}`, { jobTitle: 'Chief' }),
        403,
        'FORBIDDEN',
      );

      // ── shift assignments ──
      const rahul = w.employee('EMP-0005'); // Day Shift until 4 Jan 2027, Night Shift from 5 Jan
      const assignments = await admin.get(`${API}/employees/${rahul.id}/shift-assignments`);
      contract.response(
        'GET /employees/:employeeId/shift-assignments',
        assignments,
        200,
        single(C.ShiftAssignment.array()),
      );
      const [future, current] =
        data<
          Array<{ id: string; effectiveFrom: string; effectiveTo: string | null; shift: { name: string } }>
        >(assignments);
      expect(future).toMatchObject({
        effectiveFrom: '2027-01-05',
        effectiveTo: null,
        shift: { name: 'Night Shift' },
      });
      expect(current).toMatchObject({
        effectiveFrom: '2025-01-06',
        effectiveTo: '2027-01-04',
        shift: { name: 'Day Shift' },
      });
      contract.response(
        'GET own shift assignments as EMPLOYEE',
        await w.as.employee.get(`${API}/employees/${w.employee('EMP-0002').id}/shift-assignments`),
        200,
        single(C.ShiftAssignment.array()),
      );
      contract.error(
        "GET another employee's shift assignments as EMPLOYEE",
        await w.as.employee.get(`${API}/employees/${rahul.id}/shift-assignments`),
        403,
        'FORBIDDEN',
      );

      contract.error(
        'DELETE a shift assignment that has already started',
        await admin.delete(`${API}/employees/${rahul.id}/shift-assignments/${current!.id}`),
        409,
        'CONFLICT',
      );
      contract.response(
        'DELETE a future-dated shift assignment',
        await admin.delete(`${API}/employees/${rahul.id}/shift-assignments/${future!.id}`),
        204,
      );
      contract.error(
        'DELETE /employees/:employeeId/shift-assignments/:assignmentId (unknown)',
        await admin.delete(`${API}/employees/${rahul.id}/shift-assignments/${unknown}`),
        404,
        'NOT_FOUND',
      );

      // A new assignment closes the open one the day before it starts.
      const priya = w.employee('EMP-0004');
      const assigned = await admin.post(`${API}/employees/${priya.id}/shift-assignments`, {
        shiftId,
        effectiveFrom: '2027-02-01',
        effectiveTo: '2027-02-28',
      });
      contract.response(
        'POST /employees/:employeeId/shift-assignments',
        assigned,
        201,
        single(C.ShiftAssignment),
      );
      const after = data<Array<{ effectiveFrom: string; effectiveTo: string | null }>>(
        await admin.get(`${API}/employees/${priya.id}/shift-assignments`),
      );
      expect(after.map((row) => [row.effectiveFrom, row.effectiveTo])).toEqual([
        ['2027-02-01', '2027-02-28'],
        ['2023-02-13', '2027-01-31'],
      ]);
      const overlap = contract.error(
        'POST an overlapping shift assignment',
        await admin.post(`${API}/employees/${priya.id}/shift-assignments`, {
          shiftId,
          effectiveFrom: '2027-02-10',
        }),
        409,
        'CONFLICT',
      );
      expect(overlap.error.details.length).toBeGreaterThan(0);
      contract.error(
        'POST a shift assignment with an unknown shiftId',
        await admin.post(`${API}/employees/${priya.id}/shift-assignments`, {
          shiftId: unknown,
          effectiveFrom: '2027-03-01',
        }),
        422,
        'UNPROCESSABLE',
      );
      contract.error(
        'POST a shift assignment for an unknown employee',
        await admin.post(`${API}/employees/${unknown}/shift-assignments`, {
          shiftId,
          effectiveFrom: '2027-03-01',
        }),
        404,
        'NOT_FOUND',
      );

      // DELETE /shifts archives; it is refused while current or future assignments exist.
      contract.error(
        'DELETE /shifts/:shiftId with a future assignment',
        await admin.delete(`${API}/shifts/${shiftId}`),
        409,
        'CONFLICT',
      );
      const spareShift = data<{ id: string }>(minimalShift).id;
      contract.response('DELETE /shifts/:shiftId', await admin.delete(`${API}/shifts/${spareShift}`), 204);
      const archivedShift = await admin.get(`${API}/shifts/${spareShift}`);
      contract.response('GET /shifts/:shiftId (archived)', archivedShift, 200, single(C.Shift));
      expect(data(archivedShift)).toMatchObject({ status: 'ARCHIVED' });
      contract.response(
        'PATCH /shifts/:shiftId (restore)',
        await admin.patch(`${API}/shifts/${spareShift}`, { status: 'ACTIVE' }),
        200,
        single(C.Shift),
      );
      contract.assertClean();
    },
    TIMEOUT,
  );

  it(
    '§6 attendance and correction requests',
    async () => {
      const contract = new ContractCheck();
      const w = await world('with-attendance');
      const { employee, manager, admin } = w.as;
      const demo = w.employee('EMP-0002');
      const unknown = randomUUID();
      const todayOf = (response: supertest.Response) =>
        data<{
          state: string;
          allowedActions: string[];
          day: { id: string; status: string; breakSeconds: number } | null;
          openSession: { id: string; breaks: Array<{ id: string; endedAt: string | null }> } | null;
          openBreak: { id: string; breakType: string } | null;
        }>(response);

      // ── the four actions ──
      const before = await employee.get(`${API}/attendance/me/today`);
      contract.response('GET /attendance/me/today (not started)', before, 200, single(C.AttendanceToday));
      expect(todayOf(before)).toMatchObject({
        state: 'NOT_STARTED',
        day: null,
        openSession: null,
        openBreak: null,
        allowedActions: ['CHECK_IN'],
      });

      contract.error(
        'POST /attendance/check-in without Idempotency-Key',
        await employee.post(`${API}/attendance/check-in`, {}),
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      );
      contract.error(
        'POST /attendance/check-in with a too short Idempotency-Key',
        await act(employee, 'check-in', {}, 'short'),
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
      );
      contract.error(
        'POST /attendance/check-out before any check-in',
        await act(employee, 'check-out'),
        409,
        'INVALID_STATE_TRANSITION',
      );
      contract.error(
        'POST /attendance/breaks/start before any check-in',
        await act(employee, 'breaks/start'),
        409,
        'INVALID_STATE_TRANSITION',
      );
      contract.error(
        'POST /attendance/check-in with an unknown siteId',
        await act(employee, 'check-in', { siteId: unknown }),
        422,
        'UNPROCESSABLE',
      );
      contract.error(
        'POST /attendance/check-in with an unknown property',
        await act(employee, 'check-in', { late: true }),
        400,
        'VALIDATION_ERROR',
      );

      const key = randomUUID();
      const checkInBody = {
        clientTime: instant('2026-12-22 10:29'),
        siteId: w.site('Head Office'),
        note: 'Front gate',
      };
      const checkedIn = await act(employee, 'check-in', checkInBody, key);
      contract.response('POST /attendance/check-in', checkedIn, 201, single(C.AttendanceToday));
      expect(todayOf(checkedIn)).toMatchObject({
        state: 'WORKING',
        day: { status: 'IN_PROGRESS' },
        openBreak: null,
        allowedActions: ['CHECK_OUT', 'BREAK_START'],
      });
      expect(checkedIn.headers['idempotency-replayed']).toBeUndefined();
      // Same key + same body → the original response, flagged as a replay.
      const replay = await act(employee, 'check-in', checkInBody, key);
      contract.response('POST /attendance/check-in (replay)', replay, 201, single(C.AttendanceToday));
      expect(replay.headers['idempotency-replayed']).toBe('true');
      expect(replay.body).toEqual(checkedIn.body);
      expect(await prisma.workSession.count({ where: { employeeId: demo.id, endedAt: null } })).toBe(1);
      contract.error(
        'POST /attendance/check-in with a reused key and another body',
        await act(employee, 'check-in', { note: 'Other' }, key),
        409,
        'IDEMPOTENCY_KEY_REUSED',
      );
      contract.error(
        'POST /attendance/check-in while checked in',
        await act(employee, 'check-in'),
        409,
        'INVALID_STATE_TRANSITION',
      );
      contract.error(
        'POST /attendance/breaks/end while not on a break',
        await act(employee, 'breaks/end'),
        409,
        'INVALID_STATE_TRANSITION',
      );

      setClock('2026-12-22 12:30', ZONE);
      const onBreak = await act(employee, 'breaks/start', {
        breakType: 'MEAL',
        clientTime: instant('2026-12-22 12:30'),
      });
      contract.response('POST /attendance/breaks/start', onBreak, 201, single(C.AttendanceToday));
      expect(todayOf(onBreak)).toMatchObject({
        state: 'ON_BREAK',
        openBreak: { breakType: 'MEAL' },
        allowedActions: ['CHECK_OUT', 'BREAK_END'],
      });
      contract.error(
        'POST /attendance/breaks/start while on a break',
        await act(employee, 'breaks/start'),
        409,
        'INVALID_STATE_TRANSITION',
      );
      contract.error(
        'POST /attendance/breaks/start with an unknown break type',
        await act(employee, 'breaks/start', { breakType: 'NAP' }),
        400,
        'VALIDATION_ERROR',
      );
      setClock('2026-12-22 13:00', ZONE);
      const live = await employee.get(`${API}/attendance/me/today`);
      contract.response('GET /attendance/me/today (on a break)', live, 200, single(C.AttendanceToday));
      expect(data(live)).toMatchObject({
        liveGrossWorkSeconds: 9000,
        liveBreakSeconds: 1800,
        liveNetWorkSeconds: 7200,
      });
      const backToWork = await act(employee, 'breaks/end', { clientTime: instant('2026-12-22 13:00') });
      contract.response('POST /attendance/breaks/end', backToWork, 200, single(C.AttendanceToday));
      expect(todayOf(backToWork)).toMatchObject({ state: 'WORKING', openBreak: null });

      // breakType defaults to REST; checking out with an open break ends it at the same instant.
      setClock('2026-12-22 16:00', ZONE);
      const rest = await act(employee, 'breaks/start', {});
      contract.response('POST /attendance/breaks/start (default type)', rest, 201, single(C.AttendanceToday));
      expect(todayOf(rest).openBreak).toMatchObject({ breakType: 'REST' });
      setClock('2026-12-22 16:10', ZONE);
      const checkedOut = await act(employee, 'check-out', {
        clientTime: instant('2026-12-22 16:10'),
        note: 'Early finish',
      });
      contract.response('POST /attendance/check-out', checkedOut, 200, single(C.AttendanceToday));
      expect(todayOf(checkedOut)).toMatchObject({
        state: 'COMPLETED',
        openSession: null,
        openBreak: null,
        allowedActions: ['CHECK_IN'],
        day: { status: 'COMPLETED', breakSeconds: 2400 },
      });
      const dayId = todayOf(checkedOut).day!.id;

      // COMPLETED → WORKING: a second session on the same day is allowed.
      setClock('2026-12-22 17:00', ZONE);
      contract.response(
        'POST /attendance/check-in (second session)',
        await act(employee, 'check-in'),
        201,
        single(C.AttendanceToday),
      );
      setClock('2026-12-22 18:00', ZONE);
      contract.response(
        'POST /attendance/check-out (second session)',
        await act(employee, 'check-out'),
        200,
        single(C.AttendanceToday),
      );
      contract.error(
        'POST /attendance/check-in as AUDITOR (no attendance:self)',
        await act(w.as.auditor, 'check-in'),
        403,
        'FORBIDDEN',
      );
      contract.error(
        'POST /attendance/check-in without an employee record',
        await act(admin, 'check-in'),
        403,
        'FORBIDDEN',
      );

      // ── own history ──
      const mine = await employee.get(`${API}/attendance/me`);
      contract.response('GET /attendance/me', mine, 200, list(C.AttendanceDay));
      // Default range: the last 30 days — the whole seeded history plus today.
      expect((mine.body as { meta: { total: number } }).meta.total).toBe(
        await prisma.attendanceDay.count({ where: { employeeId: demo.id } }),
      );
      const mineRanged = await employee.get(
        `${API}/attendance/me?from=2026-12-14&to=2026-12-18&pageSize=2&page=2`,
      );
      contract.response('GET /attendance/me (range, page 2)', mineRanged, 200, list(C.AttendanceDay));
      expect(mineRanged.body).toMatchObject({ meta: { page: 2, pageSize: 2, total: 4, totalPages: 2 } }); // 16 Dec was not recorded
      contract.error(
        'GET /attendance/me with to before from',
        await employee.get(`${API}/attendance/me?from=2026-12-18&to=2026-12-14`),
        400,
        'VALIDATION_ERROR',
      );
      const summary = await employee.get(`${API}/attendance/me/summary?from=2026-12-14&to=2026-12-18`);
      contract.response('GET /attendance/me/summary', summary, 200, single(C.AttendanceSummary));
      expect(data(summary)).toMatchObject({
        from: '2026-12-14',
        to: '2026-12-18',
        daysWorked: 4,
        lateDays: 1,
        scheduledSeconds: 5 * 9 * 3600,
      });
      contract.response(
        'GET /attendance/me/summary (default range)',
        await employee.get(`${API}/attendance/me/summary`),
        200,
        single(C.AttendanceSummary),
      );

      // ── scoped list ──
      const all = await admin.get(`${API}/attendance?from=2026-12-01&to=2026-12-22&pageSize=100`);
      contract.response('GET /attendance', all, 200, list(C.AttendanceDay));
      for (const query of [
        `employeeId=${demo.id}`,
        `departmentId=${w.department('Security')}`,
        `siteId=${w.site('Warehouse')}`,
        'status=IN_PROGRESS',
        'isLate=true',
        'flagged=false',
        'q=verma',
        'from=2026-12-21T00:00:00%2B05:30&to=2026-12-21',
        'sort=netWorkSeconds:desc',
        'sort=localWorkDate:asc&pageSize=5',
      ]) {
        const filtered = await admin.get(`${API}/attendance?${query}`);
        contract.response(`GET /attendance?${query}`, filtered, 200, list(C.AttendanceDay));
        expect(data<unknown[]>(filtered).length, query).toBeGreaterThan(0);
      }
      const lateOnly = data<Array<{ isLate: boolean }>>(
        await admin.get(`${API}/attendance?isLate=true&pageSize=100`),
      );
      expect(lateOnly.every((row) => row.isLate)).toBe(true);
      contract.error(
        'GET /attendance with an invalid boolean',
        await admin.get(`${API}/attendance?isLate=yes`),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'GET /attendance as EMPLOYEE',
        await employee.get(`${API}/attendance`),
        403,
        'FORBIDDEN',
      );

      // ── detail ──
      const corrected = await prisma.attendanceDay.findFirstOrThrow({
        where: { employeeId: demo.id, hasAdjustments: true },
      });
      const detail = await manager.get(`${API}/attendance/${corrected.id}`);
      contract.response('GET /attendance/:attendanceId', detail, 200, single(C.AttendanceDayDetail));
      expect(data<{ events: unknown[]; corrections: unknown[]; sessions: unknown[] }>(detail)).toMatchObject({
        sessions: [{ source: 'EMPLOYEE_MANUAL' }],
        corrections: [{ status: 'APPROVED', reviewedBy: { fullName: 'Demo Manager' } }],
      });
      const events = data<{ events: Array<{ eventType: string; metadata: unknown; actor: unknown }> }>(
        detail,
      ).events;
      expect(events.at(-1)).toMatchObject({
        eventType: 'ADMIN_ADJUSTMENT',
        actor: { fullName: 'Demo Manager' },
        metadata: { type: 'EDIT_SESSION', before: {}, after: {} },
      });
      contract.response(
        'GET /attendance/:attendanceId (own day)',
        await employee.get(`${API}/attendance/${dayId}`),
        200,
        single(C.AttendanceDayDetail),
      );
      const foreign = await prisma.attendanceDay.findFirstOrThrow({
        where: { employee: { employeeCode: 'EMP-0010' } },
      });
      contract.error(
        "GET /attendance/:attendanceId (someone else's day, as EMPLOYEE)",
        await employee.get(`${API}/attendance/${foreign.id}`),
        404,
        'NOT_FOUND',
      );
      contract.error(
        'GET /attendance/:attendanceId outside the TEAM scope',
        await manager.get(`${API}/attendance/${foreign.id}`),
        404,
        'NOT_FOUND',
      );
      contract.error(
        'GET /attendance/:attendanceId (unknown)',
        await admin.get(`${API}/attendance/${unknown}`),
        404,
        'NOT_FOUND',
      );

      // ── admin adjustments: every change type ──
      const arjun = w.employee('EMP-0010');
      const added = await admin.post(`${API}/attendance/adjustments`, {
        employeeId: arjun.id,
        change: {
          type: 'ADD_SESSION',
          startedAt: instant('2026-12-20 08:00'),
          endedAt: instant('2026-12-20 12:00'),
        },
        reason: 'Sunday stock-take, recorded on paper',
      });
      contract.response(
        'POST /attendance/adjustments (ADD_SESSION)',
        added,
        201,
        single(C.AttendanceDayDetail),
      );
      const addedDay = data<{
        id: string;
        localWorkDate: string;
        hasAdjustments: boolean;
        grossWorkSeconds: number;
        sessions: Array<{ id: string; source: string }>;
        events: Array<{ eventType: string; source: string }>;
      }>(added);
      expect(addedDay).toMatchObject({
        localWorkDate: '2026-12-20',
        hasAdjustments: true,
        grossWorkSeconds: 4 * 3600,
        sessions: [{ source: 'ADMIN_MANUAL' }],
        events: [{ eventType: 'ADMIN_ADJUSTMENT', source: 'ADMIN_MANUAL' }],
      });
      const sessionId = addedDay.sessions[0]!.id;
      const edited = await admin.post(`${API}/attendance/adjustments`, {
        employeeId: arjun.id,
        change: { type: 'EDIT_SESSION', workSessionId: sessionId, endedAt: instant('2026-12-20 13:00') },
        reason: 'Left an hour later',
      });
      contract.response(
        'POST /attendance/adjustments (EDIT_SESSION)',
        edited,
        201,
        single(C.AttendanceDayDetail),
      );
      expect(data(edited)).toMatchObject({ grossWorkSeconds: 5 * 3600 });
      const seededBreak = await prisma.break.findFirstOrThrow({
        where: { employeeId: arjun.id, endedAt: { not: null } },
        orderBy: { startedAt: 'desc' },
      });
      const breakEdited = await admin.post(`${API}/attendance/adjustments`, {
        employeeId: arjun.id,
        change: {
          type: 'EDIT_BREAK',
          breakId: seededBreak.id,
          endedAt: new Date(seededBreak.startedAt.getTime() + 5 * 60_000).toISOString(),
        },
        reason: 'Break was five minutes only',
      });
      contract.response(
        'POST /attendance/adjustments (EDIT_BREAK)',
        breakEdited,
        201,
        single(C.AttendanceDayDetail),
      );
      const voided = await admin.post(`${API}/attendance/adjustments`, {
        employeeId: arjun.id,
        change: { type: 'VOID_SESSION', workSessionId: sessionId },
        reason: 'Entered for the wrong person',
      });
      contract.response(
        'POST /attendance/adjustments (VOID_SESSION)',
        voided,
        201,
        single(C.AttendanceDayDetail),
      );
      expect(
        data<{ grossWorkSeconds: number; sessions: Array<{ voidedAt: string | null }>; events: unknown[] }>(
          voided,
        ),
      ).toMatchObject({ grossWorkSeconds: 0, sessions: [{ voidedAt: expect.any(String) }] });
      expect(data<{ events: unknown[] }>(voided).events).toHaveLength(3); // history is appended to, never rewritten
      expect(
        await prisma.auditLog.count({
          where: { action: 'attendance.adjusted', actorUserId: w.users.admin.id },
        }),
      ).toBe(5); // 4 here + 1 seeded

      const adjust = (change: object, reason = 'Correcting the record') =>
        admin.post(`${API}/attendance/adjustments`, { employeeId: arjun.id, change, reason });
      contract.error(
        'adjustment in the future',
        await adjust({
          type: 'ADD_SESSION',
          startedAt: instant('2026-12-23 08:00'),
          endedAt: instant('2026-12-23 12:00'),
        }),
        422,
        'UNPROCESSABLE',
      );
      // Both instants in the body: a malformed request. Against a stored instant: a rule violation.
      contract.error(
        'adjustment with endedAt before startedAt (both in the body)',
        await adjust({
          type: 'ADD_SESSION',
          startedAt: instant('2026-12-20 12:00'),
          endedAt: instant('2026-12-20 08:00'),
        }),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'adjustment moving endedAt before the stored startedAt',
        await adjust({
          type: 'EDIT_BREAK',
          breakId: seededBreak.id,
          endedAt: new Date(seededBreak.startedAt.getTime() - 60_000).toISOString(),
        }),
        422,
        'UNPROCESSABLE',
      );
      contract.error(
        'adjustment longer than 24 h',
        await adjust({
          type: 'ADD_SESSION',
          startedAt: instant('2026-12-05 20:00'),
          endedAt: instant('2026-12-06 20:30'),
        }),
        422,
        'UNPROCESSABLE',
      );
      contract.error(
        'adjustment overlapping another session',
        await adjust({
          type: 'ADD_SESSION',
          startedAt: instant('2026-12-21 08:00'),
          endedAt: instant('2026-12-21 09:00'),
        }),
        409,
        'CONFLICT',
      );
      contract.error(
        'adjustment with a 4-character reason',
        await adjust({ type: 'VOID_SESSION', workSessionId: sessionId }, 'oops'),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'adjustment for an unknown employeeId',
        await admin.post(`${API}/attendance/adjustments`, {
          employeeId: unknown,
          change: { type: 'VOID_SESSION', workSessionId: sessionId },
          reason: 'Correcting the record',
        }),
        422,
        'UNPROCESSABLE',
      );
      contract.error(
        'POST /attendance/adjustments as MANAGER (no attendance:manage)',
        await manager.post(`${API}/attendance/adjustments`, {
          employeeId: demo.id,
          change: { type: 'VOID_SESSION', workSessionId: sessionId },
          reason: 'Correcting the record',
        }),
        403,
        'FORBIDDEN',
      );

      // ── correction requests ──
      const ownRequests = await employee.get(`${API}/attendance/corrections`);
      contract.response(
        'GET /attendance/corrections (scope=mine, default)',
        ownRequests,
        200,
        list(C.CorrectionRequest),
      );
      expect(
        data<Array<{ status: string }>>(ownRequests)
          .map((row) => row.status)
          .sort(),
      ).toEqual(['APPROVED', 'PENDING']);
      const queue = await manager.get(
        `${API}/attendance/corrections?scope=review&status=PENDING&employeeId=${demo.id}&from=2026-12-01&to=2026-12-31`,
      );
      contract.response('GET /attendance/corrections (scope=review)', queue, 200, list(C.CorrectionRequest));
      const pending = data<Array<{ id: string; status: string; reviewedBy: unknown }>>(queue)[0]!;
      expect(pending).toMatchObject({ status: 'PENDING', reviewedBy: null });
      contract.error(
        'GET /attendance/corrections?scope=review as EMPLOYEE',
        await employee.get(`${API}/attendance/corrections?scope=review`),
        403,
        'FORBIDDEN',
      );
      contract.response(
        'GET /attendance/corrections/:id (owner)',
        await employee.get(`${API}/attendance/corrections/${pending.id}`),
        200,
        single(C.CorrectionRequest),
      );
      contract.response(
        'GET /attendance/corrections/:id (reviewer)',
        await manager.get(`${API}/attendance/corrections/${pending.id}`),
        200,
        single(C.CorrectionRequest),
      );
      contract.error(
        'GET /attendance/corrections/:id (neither owner nor reviewer)',
        await w.as.operator.get(`${API}/attendance/corrections/${pending.id}`),
        404,
        'NOT_FOUND',
      );

      const approved = await manager.post(`${API}/attendance/corrections/${pending.id}/approve`, {
        note: 'Site log confirms it',
      });
      contract.response(
        'POST /attendance/corrections/:id/approve',
        approved,
        200,
        single(C.CorrectionRequest),
      );
      expect(data(approved)).toMatchObject({
        status: 'APPROVED',
        reviewedBy: { fullName: 'Demo Manager' },
        reviewNote: 'Site log confirms it',
        attendanceDayId: expect.any(String),
        localWorkDate: '2026-12-16',
      });
      contract.error(
        'approving a request that is already decided',
        await manager.post(`${API}/attendance/corrections/${pending.id}/approve`, {}),
        409,
        'CONFLICT',
      );
      contract.error(
        'cancelling a request that is already decided',
        await employee.post(`${API}/attendance/corrections/${pending.id}/cancel`),
        409,
        'CONFLICT',
      );

      const todaySessions = await prisma.workSession.findMany({
        where: { attendanceDayId: dayId },
        orderBy: { startedAt: 'asc' },
      });
      const file = (change: object, localWorkDate = '2026-12-22', reason = 'Please correct my record') =>
        employee.post(`${API}/attendance/corrections`, { localWorkDate, change, reason });
      const toReject = await file({
        type: 'EDIT_SESSION',
        workSessionId: todaySessions[0]!.id,
        startedAt: instant('2026-12-22 09:00'),
      });
      contract.response(
        'POST /attendance/corrections (EDIT_SESSION)',
        toReject,
        201,
        single(C.CorrectionRequest),
      );
      expect(data(toReject)).toMatchObject({
        status: 'PENDING',
        type: 'EDIT_SESSION',
        attendanceDayId: dayId,
        requestedBy: { fullName: 'Demo Employee' },
        reviewedAt: null,
        reviewNote: null,
      });
      const toCancel = await file({ type: 'VOID_SESSION', workSessionId: todaySessions[1]!.id });
      contract.response(
        'POST /attendance/corrections (VOID_SESSION)',
        toCancel,
        201,
        single(C.CorrectionRequest),
      );
      const todayBreak = await prisma.break.findFirstOrThrow({
        where: { workSessionId: todaySessions[0]!.id, breakType: 'MEAL' },
      });
      contract.response(
        'POST /attendance/corrections (EDIT_BREAK)',
        await file({ type: 'EDIT_BREAK', breakId: todayBreak.id, endedAt: instant('2026-12-22 12:50') }),
        201,
        single(C.CorrectionRequest),
      );
      contract.response(
        'POST /attendance/corrections (ADD_SESSION)',
        await file(
          {
            type: 'ADD_SESSION',
            startedAt: instant('2026-12-19 10:00'),
            endedAt: instant('2026-12-19 12:00'),
          },
          '2026-12-19',
        ),
        201,
        single(C.CorrectionRequest),
      );

      contract.error(
        'correction with a reason shorter than 5 characters',
        await file({ type: 'VOID_SESSION', workSessionId: todaySessions[1]!.id }, '2026-12-22', 'no'),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'correction with a time in the future',
        await file({
          type: 'ADD_SESSION',
          startedAt: instant('2026-12-22 19:00'),
          endedAt: instant('2026-12-22 20:00'),
        }),
        422,
        'UNPROCESSABLE',
      );
      contract.error(
        "correction for someone else's session",
        await file({ type: 'VOID_SESSION', workSessionId: sessionId }),
        422,
        'UNPROCESSABLE',
      );
      contract.error(
        'correction overlapping another session',
        await file(
          {
            type: 'ADD_SESSION',
            startedAt: instant('2026-12-21 10:00'),
            endedAt: instant('2026-12-21 11:00'),
          },
          '2026-12-21',
        ),
        409,
        'CONFLICT',
      );
      contract.error(
        'POST /attendance/corrections as AUDITOR',
        await w.as.auditor.post(`${API}/attendance/corrections`, {
          localWorkDate: '2026-12-22',
          change: { type: 'VOID_SESSION', workSessionId: sessionId },
          reason: 'Please correct',
        }),
        403,
        'FORBIDDEN',
      );

      const rejectId = data<{ id: string }>(toReject).id;
      contract.error(
        'POST /attendance/corrections/:id/reject without a note',
        await manager.post(`${API}/attendance/corrections/${rejectId}/reject`, {}),
        400,
        'VALIDATION_ERROR',
      );
      const rejected = await manager.post(`${API}/attendance/corrections/${rejectId}/reject`, {
        note: 'The gate log says 10:30',
      });
      contract.response(
        'POST /attendance/corrections/:id/reject',
        rejected,
        200,
        single(C.CorrectionRequest),
      );
      expect(data(rejected)).toMatchObject({
        status: 'REJECTED',
        reviewNote: 'The gate log says 10:30',
        reviewedAt: expect.any(String),
      });
      const cancelId = data<{ id: string }>(toCancel).id;
      contract.error(
        'cancelling a request as its reviewer',
        await manager.post(`${API}/attendance/corrections/${cancelId}/cancel`),
        403,
        'FORBIDDEN',
      );
      const cancelled = await employee.post(`${API}/attendance/corrections/${cancelId}/cancel`);
      contract.response(
        'POST /attendance/corrections/:id/cancel',
        cancelled,
        200,
        single(C.CorrectionRequest),
      );
      expect(data(cancelled)).toMatchObject({ status: 'CANCELLED', reviewedBy: null });
      contract.error(
        'POST /attendance/corrections/:id/approve (unknown)',
        await manager.post(`${API}/attendance/corrections/${unknown}/approve`, {}),
        404,
        'NOT_FOUND',
      );
      contract.error(
        'POST /attendance/corrections/:id/approve as EMPLOYEE',
        await employee.post(`${API}/attendance/corrections/${cancelId}/approve`, {}),
        403,
        'FORBIDDEN',
      );

      // "never one's own": the manager files a request and cannot review it; the admin can.
      const managerDay = await prisma.workSession.findFirstOrThrow({
        where: { employee: { employeeCode: 'EMP-0001' }, endedAt: { not: null } },
        orderBy: { startedAt: 'desc' },
        include: { attendanceDay: true },
      });
      const ownRequest = await manager.post(`${API}/attendance/corrections`, {
        localWorkDate: managerDay.attendanceDay.localWorkDate.toISOString().slice(0, 10),
        change: {
          type: 'EDIT_SESSION',
          workSessionId: managerDay.id,
          endedAt: new Date(managerDay.endedAt!.getTime() + 60_000).toISOString(),
        },
        reason: 'Left a minute later',
      });
      contract.response(
        'POST /attendance/corrections (as MANAGER)',
        ownRequest,
        201,
        single(C.CorrectionRequest),
      );
      const ownRequestId = data<{ id: string }>(ownRequest).id;
      contract.error(
        'approving your own correction request',
        await manager.post(`${API}/attendance/corrections/${ownRequestId}/approve`, {}),
        403,
        'FORBIDDEN',
      );
      contract.error(
        'rejecting your own correction request',
        await manager.post(`${API}/attendance/corrections/${ownRequestId}/reject`, { note: 'No' }),
        403,
        'FORBIDDEN',
      );
      const reviewQueue = data<Array<{ id: string }>>(
        await manager.get(`${API}/attendance/corrections?scope=review&pageSize=100`),
      );
      expect(reviewQueue.some((row) => row.id === ownRequestId)).toBe(false);
      contract.response(
        'approving it as ADMIN',
        await admin.post(`${API}/attendance/corrections/${ownRequestId}/approve`, {}),
        200,
        single(C.CorrectionRequest),
      );
      contract.assertClean();
    },
    TIMEOUT,
  );

  it(
    '§7 dashboard, reports, exports and audit logs',
    async () => {
      const contract = new ContractCheck();
      const w = await world('with-attendance');
      const { admin, manager, auditor } = w.as;
      const range = 'from=2026-12-01&to=2026-12-21';

      // A camera with a health history, for the camera sections.
      const camera = await createCamera(w.users.admin.organizationId, w.site('Head Office'), {
        name: 'Lobby',
        status: 'ONLINE',
        lastHealthStatus: 'ONLINE',
        lastHealthCheckAt: at('2026-12-21 12:00', ZONE),
        lastOnlineAt: at('2026-12-21 12:00', ZONE),
      });
      const idle = await createCamera(w.users.admin.organizationId, w.site('Warehouse'), { name: 'Dock' });
      // The demo seed may bring cameras of its own (all still PENDING): count instead of assuming.
      const cameraCount = await prisma.camera.count();
      const headOfficeCameras = await prisma.camera.count({ where: { siteId: w.site('Head Office') } });
      await prisma.cameraHealthEvent.createMany({
        data: (['ONLINE', 'ONLINE', 'ONLINE', 'OFFLINE'] as const).map((status, index) => ({
          organizationId: camera.organizationId,
          cameraId: camera.id,
          status,
          source: 'SCHEDULED' as const,
          checkedAt: at(`2026-12-2${index === 3 ? 0 : 1} 1${index}:00`, ZONE),
        })),
      });

      // ── dashboard ──
      const dashboard = await admin.get(`${API}/dashboard/summary`);
      contract.response('GET /dashboard/summary (ADMIN)', dashboard, 200, single(C.DashboardSummary));
      const summary = data<{
        date: string;
        attendance: Record<string, number>;
        cameras: Record<string, number>;
        trend: Array<{ date: string }>;
        exceptions: Array<{ type: string; attendanceDayId: string | null }>;
        pendingCorrections: number;
        recentActivity: unknown[];
      }>(dashboard);
      expect(summary).toMatchObject({
        date: '2026-12-22',
        timezone: ZONE,
        cameras: {
          total: cameraCount,
          online: 1,
          pending: cameraCount - 1,
          offline: 0,
          error: 0,
          disabled: 0,
        },
        pendingCorrections: 1,
      });
      expect(summary.attendance).toMatchObject({
        activeEmployees: 13,
        scheduled: 12,
        present: 0,
        working: 0,
        onBreak: 0,
        completed: 0,
      });
      expect(summary.trend.map((point) => point.date)).toEqual(
        Array.from({ length: 14 }, (_, index) => `2026-12-${String(9 + index).padStart(2, '0')}`),
      );
      expect(summary.recentActivity).toHaveLength(Math.min(10, await prisma.auditLog.count()));
      // At 10:30 the early and day shifts are past start + grace, the night shift is not: absences so far.
      expect(summary.attendance.absent).toBe(11);
      expect(summary.exceptions.filter((item) => item.type === 'MISSING_CHECK_OUT')).toHaveLength(1);
      expect(
        summary.exceptions
          .filter((item) => item.type === 'ABSENT')
          .every((item) => item.attendanceDayId === null),
      ).toBe(true);
      const past = await admin.get(`${API}/dashboard/summary?date=2026-12-18`);
      contract.response('GET /dashboard/summary?date=', past, 200, single(C.DashboardSummary));
      expect(
        data<{ exceptions: Array<{ type: string }> }>(past).exceptions.some((item) => item.type === 'LATE'),
      ).toBe(true);
      contract.error(
        'GET /dashboard/summary with a malformed date',
        await admin.get(`${API}/dashboard/summary?date=18-12-2026`),
        400,
        'VALIDATION_ERROR',
      );

      // Sections are filtered by the caller's other permissions.
      const forManager = await manager.get(`${API}/dashboard/summary`);
      contract.response('GET /dashboard/summary (MANAGER)', forManager, 200, single(C.DashboardSummary));
      expect(data(forManager)).toMatchObject({
        cameras: null,
        recentActivity: null,
        pendingCorrections: 1,
        attendance: { activeEmployees: 6 },
      });
      const forOperator = await w.as.operator.get(`${API}/dashboard/summary`);
      contract.response(
        'GET /dashboard/summary (SECURITY_OPERATOR)',
        forOperator,
        200,
        single(C.DashboardSummary),
      );
      expect(data(forOperator)).toMatchObject({
        attendance: null,
        trend: null,
        exceptions: null,
        pendingCorrections: null,
        recentActivity: null,
        cameras: { total: headOfficeCameras }, // site-limited to Head Office
      });
      const forAuditor = await auditor.get(`${API}/dashboard/summary`);
      contract.response('GET /dashboard/summary (AUDITOR)', forAuditor, 200, single(C.DashboardSummary));
      expect(data(forAuditor)).toMatchObject({
        pendingCorrections: null,
        attendance: { activeEmployees: 13 },
      });
      expect(data<{ recentActivity: unknown[] }>(forAuditor).recentActivity).toHaveLength(
        summary.recentActivity.length,
      );
      contract.error(
        'GET /dashboard/summary as EMPLOYEE',
        await w.as.employee.get(`${API}/dashboard/summary`),
        403,
        'FORBIDDEN',
      );

      // ── reports ──
      const attendance = await admin.get(`${API}/reports/attendance?${range}&pageSize=100`);
      contract.response(
        'GET /reports/attendance',
        attendance,
        200,
        list(C.AttendanceReportRow, C.attendanceReportMeta),
      );
      const statuses = new Set(data<Array<{ status: string }>>(attendance).map((row) => row.status));
      for (const [query, check] of [
        [
          `employeeId=${w.employee('EMP-0002').id}`,
          (row: { employeeCode: string }) => row.employeeCode === 'EMP-0002',
        ],
        [
          `departmentId=${w.department('Operations')}`,
          (row: { departmentName: string }) => row.departmentName === 'Operations',
        ],
        [
          `siteId=${w.site('Warehouse')}`,
          (row: { departmentName: string }) => row.departmentName === 'Warehouse & Logistics',
        ],
        [
          'status=PRESENT',
          (row: { status: string }) => row.status === 'PRESENT' || row.status === 'IN_PROGRESS',
        ],
        ['status=LATE', (row: { status: string }) => row.status === 'LATE'],
        [
          'status=ABSENT',
          (row: { status: string; firstCheckInAt: string | null }) =>
            row.status === 'ABSENT' && row.firstCheckInAt === null,
        ],
      ] as Array<[string, (row: never) => boolean]>) {
        const filtered = await admin.get(`${API}/reports/attendance?${range}&${query}&pageSize=100`);
        contract.response(
          `GET /reports/attendance?${query}`,
          filtered,
          200,
          list(C.AttendanceReportRow, C.attendanceReportMeta),
        );
        const rows = data<never[]>(filtered);
        expect(rows.length, query).toBeGreaterThan(0);
        expect(rows.every(check), query).toBe(true);
      }
      expect(statuses).toEqual(new Set(['PRESENT', 'LATE', 'ABSENT', 'IN_PROGRESS']));
      contract.error(
        'GET /reports/attendance without from/to',
        await admin.get(`${API}/reports/attendance`),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'GET /reports/attendance over more than 92 days',
        await admin.get(`${API}/reports/attendance?from=2026-09-01&to=2026-12-21`),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'GET /reports/attendance with an unknown status',
        await admin.get(`${API}/reports/attendance?${range}&status=IN_PROGRESS`),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'GET /reports/attendance as EMPLOYEE',
        await w.as.employee.get(`${API}/reports/attendance?${range}`),
        403,
        'FORBIDDEN',
      );
      // Scoped: the manager's report only covers the team.
      const teamReport = await manager.get(`${API}/reports/attendance?${range}&pageSize=100`);
      contract.response(
        'GET /reports/attendance (TEAM scope)',
        teamReport,
        200,
        list(C.AttendanceReportRow, C.attendanceReportMeta),
      );
      expect(
        [...new Set(data<Array<{ employeeCode: string }>>(teamReport).map((row) => row.employeeCode))].sort(),
      ).toEqual(['EMP-0001', 'EMP-0002', 'EMP-0003', 'EMP-0004', 'EMP-0005', 'EMP-0006']);

      const hours = await admin.get(`${API}/reports/working-hours?${range}&pageSize=100`);
      contract.response('GET /reports/working-hours', hours, 200, list(C.WorkingHoursRow));
      expect(data<unknown[]>(hours)).toHaveLength(13);
      contract.response(
        'GET /reports/working-hours (filters)',
        await admin.get(
          `${API}/reports/working-hours?${range}&departmentId=${w.department('Security')}&siteId=${w.site('Head Office')}`,
        ),
        200,
        list(C.WorkingHoursRow),
      );
      contract.response(
        'GET /reports/working-hours (one employee)',
        await admin.get(`${API}/reports/working-hours?${range}&employeeId=${w.employee('EMP-0008').id}`),
        200,
        list(C.WorkingHoursRow),
      );

      const health = await admin.get(`${API}/reports/camera-health?from=2026-12-20&to=2026-12-21`);
      contract.response('GET /reports/camera-health', health, 200, list(C.CameraHealthRow));
      const healthRows = data<Array<{ cameraId: string }>>(health);
      expect(healthRows.find((row) => row.cameraId === camera.id)).toMatchObject({
        cameraName: 'Lobby',
        siteName: 'Head Office',
        checks: 4,
        onlineChecks: 3,
        offlineChecks: 1,
        errorChecks: 0,
        uptimePercent: 75,
      });
      expect(healthRows.find((row) => row.cameraId === idle.id)).toMatchObject({
        checks: 0,
        uptimePercent: null,
        lastHealthCheckAt: null,
        lastOnlineAt: null,
      });
      const healthBySite = await admin.get(
        `${API}/reports/camera-health?from=2026-12-20&to=2026-12-21&siteId=${w.site('Warehouse')}`,
      );
      contract.response('GET /reports/camera-health?siteId=', healthBySite, 200, list(C.CameraHealthRow));
      expect(data<unknown[]>(healthBySite)).toHaveLength(cameraCount - headOfficeCameras);
      contract.error(
        'GET /reports/camera-health as MANAGER (no cameras:read)',
        await manager.get(`${API}/reports/camera-health?${range}`),
        403,
        'FORBIDDEN',
      );

      // ── CSV exports ──
      await prisma.employee.update({
        where: { id: w.employee('EMP-0004').id },
        data: { firstName: '=HYPERLINK("http://evil")' },
      });
      for (const [report, filters, header] of [
        [
          'attendance',
          { from: '2026-12-01', to: '2026-12-21', departmentId: w.department('Operations') },
          'Date,Employee code,Employee,',
        ],
        ['working-hours', { from: '2026-12-01', to: '2026-12-21' }, 'Employee code,Employee,Department,'],
        ['camera-health', { from: '2026-12-20', to: '2026-12-21' }, 'Camera,Site,Status,'],
      ] as const) {
        const exported = await admin.post(`${API}/reports/exports`, { report, filters });
        const label = `POST /reports/exports (${report})`;
        contract.response(label, exported, 200);
        expect(exported.headers['content-type'], label).toMatch(/^text\/csv; charset=utf-8/i);
        expect(exported.headers['content-disposition'], label).toMatch(
          new RegExp(`^attachment; filename="${report}_\\d{4}-\\d{2}-\\d{2}_\\d{4}-\\d{2}-\\d{2}\\.csv"$`),
        );
        expect(exported.text.charCodeAt(0), label).toBe(0xfeff); // UTF-8 byte-order mark
        expect(exported.text.slice(1).startsWith(header), label).toBe(true);
        if (report !== 'camera-health') {
          // A cell that starts like a formula is neutralized.
          expect(exported.text, label).toContain(`"'=HYPERLINK(""http://evil"") Nair"`);
          expect(exported.text, label).not.toMatch(/(^|,)=HYPERLINK/m);
        }
      }
      expect(
        await prisma.auditLog.count({ where: { action: 'report.exported', actorUserId: w.users.admin.id } }),
      ).toBe(3);
      contract.response(
        'POST /reports/exports (MANAGER, team scope)',
        await manager.post(`${API}/reports/exports`, {
          report: 'attendance',
          filters: { from: '2026-12-01', to: '2026-12-21' },
        }),
        200,
      );
      contract.error(
        'POST /reports/exports with an unknown report',
        await admin.post(`${API}/reports/exports`, { report: 'payroll', filters: {} }),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'POST /reports/exports without the required range',
        await admin.post(`${API}/reports/exports`, { report: 'attendance', filters: {} }),
        400,
        'VALIDATION_ERROR',
      );
      contract.error(
        'POST /reports/exports as AUDITOR (no reports:export)',
        await auditor.post(`${API}/reports/exports`, {
          report: 'attendance',
          filters: { from: '2026-12-01', to: '2026-12-21' },
        }),
        403,
        'FORBIDDEN',
      );
      contract.error(
        'POST /reports/exports (camera-health) as MANAGER (no cameras:read)',
        await manager.post(`${API}/reports/exports`, {
          report: 'camera-health',
          filters: { from: '2026-12-20', to: '2026-12-21' },
        }),
        403,
        'FORBIDDEN',
      );

      // ── audit logs ──
      const logs = await auditor.get(`${API}/audit-logs?pageSize=100`);
      contract.response('GET /audit-logs', logs, 200, list(C.AuditLog));
      const logRows = data<Array<{ action: string; createdAt: string; actor: unknown }>>(logs);
      expect([...logRows].sort((a, b) => b.createdAt.localeCompare(a.createdAt))).toEqual(logRows); // newest first
      expect(logRows.some((row) => row.actor === null)).toBe(true);
      const today = new Date().toISOString().slice(0, 10);
      for (const query of [
        `actorUserId=${w.users.admin.id}`,
        'action=report.exported',
        'entityType=correction_request',
        `entityId=${w.users.admin.organizationId}`,
        'q=export',
        `from=${today}&to=${today}`,
        'sort=createdAt:asc',
      ]) {
        const filtered = await auditor.get(`${API}/audit-logs?${query}`);
        contract.response(`GET /audit-logs?${query}`, filtered, 200, list(C.AuditLog));
        expect(data<unknown[]>(filtered).length, query).toBeGreaterThan(0);
      }
      contract.error(
        'GET /audit-logs with a sort field outside the allowlist',
        await auditor.get(`${API}/audit-logs?sort=action:asc`),
        400,
        'VALIDATION_ERROR',
      );
      contract.error('GET /audit-logs as MANAGER', await manager.get(`${API}/audit-logs`), 403, 'FORBIDDEN');
      contract.assertClean();
    },
    TIMEOUT,
  );

  it(
    '§1 list envelope: defaults, bounds and paging past the end',
    async () => {
      const contract = new ContractCheck();
      const w = await world('master-data');
      const range = 'from=2026-12-01&to=2026-12-21';
      const lists: Array<[string, ApiClient, string, C.ListSchema]> = [
        ['/sites', w.as.superadmin, '', list(C.Site)],
        ['/users', w.as.superadmin, '', list(C.User)],
        ['/roles', w.as.superadmin, '', list(C.Role)],
        ['/departments', w.as.superadmin, '', list(C.Department)],
        ['/employees', w.as.superadmin, '', list(C.Employee)],
        ['/shifts', w.as.superadmin, '', list(C.Shift)],
        ['/attendance', w.as.superadmin, '', list(C.AttendanceDay)],
        ['/attendance/me', w.as.employee, '', list(C.AttendanceDay)],
        ['/attendance/corrections', w.as.employee, '', list(C.CorrectionRequest)],
        ['/reports/attendance', w.as.superadmin, range, list(C.AttendanceReportRow, C.attendanceReportMeta)],
        ['/reports/working-hours', w.as.superadmin, range, list(C.WorkingHoursRow)],
        ['/reports/camera-health', w.as.superadmin, range, list(C.CameraHealthRow)],
        ['/audit-logs', w.as.superadmin, '', list(C.AuditLog)],
      ];
      for (const [path, client, query, schema] of lists) {
        const url = (extra: string) => `${API}${path}?${[query, extra].filter(Boolean).join('&')}`;
        const first = await client.get(url(''));
        contract.response(`GET ${path}`, first, 200, schema);
        const meta = (
          first.body as { meta: { page: number; pageSize: number; total: number; totalPages: number } }
        ).meta;
        expect(meta, path).toMatchObject({ page: 1, pageSize: 20, totalPages: Math.ceil(meta.total / 20) });

        const beyond = await client.get(url('page=999&pageSize=100'));
        contract.response(`GET ${path} past the last page`, beyond, 200, schema);
        expect(beyond.body, path).toMatchObject({
          data: [],
          meta: { page: 999, pageSize: 100, total: meta.total },
        });

        for (const bad of ['page=0', 'pageSize=0', 'pageSize=101', 'page=abc']) {
          contract.error(`GET ${path}?${bad}`, await client.get(url(bad)), 400, 'VALIDATION_ERROR');
        }
      }
      // `sort` is validated against the endpoint's allowlist wherever the endpoint has one.
      const rejectsUnknownSort: string[] = [];
      for (const [path, client, query] of lists) {
        const response = await client.get(
          `${API}${path}?${[query, 'sort=nope:asc'].filter(Boolean).join('&')}`,
        );
        if (response.status === 400) {
          contract.error(`GET ${path}?sort=nope:asc`, response, 400, 'VALIDATION_ERROR');
          rejectsUnknownSort.push(path);
        } else expect(response.status, path).toBe(200);
      }
      // The other lists (own history, correction requests, the three reports) have a fixed order.
      expect(rejectsUnknownSort).toEqual([
        '/sites',
        '/users',
        '/roles',
        '/departments',
        '/employees',
        '/shifts',
        '/attendance',
        '/audit-logs',
      ]);

      // Query strings are not strict (unlike bodies): a parameter the endpoint does not know is ignored.
      const unknownParameter = [];
      for (const [path, client, query, schema] of lists) {
        const response = await client.get(
          `${API}${path}?${[query, 'unknownFilter=1'].filter(Boolean).join('&')}`,
        );
        if (response.status === 200) contract.shape(`GET ${path}?unknownFilter=1`, schema, response.body);
        unknownParameter.push([path, response.status]);
      }
      expect(unknownParameter).toEqual(lists.map(([path]) => [path, 200]));
      contract.assertClean();
    },
    TIMEOUT,
  );

  it('§10 health', async () => {
    const contract = new ContractCheck();
    const anonymous = new ApiClient();
    const live = await anonymous.get('/health/live');
    contract.shape('GET /health/live', C.HealthLive, live.body);
    expect(live.status).toBe(200);
    const ready = await anonymous.get('/health/ready');
    contract.shape('GET /health/ready', C.HealthReady, ready.body);
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({ checks: { redis: 'disabled', streaming: 'disabled' } });
    for (const response of [live, ready]) expect(response.headers['x-request-id']).toMatch(/^req_/);
    contract.assertClean();
  });
});

// ───────────────────────── who may call what (§3) ─────────────────────────

/** The permission sets of the system roles, as printed in §3 of the contract. */
const ALL_PERMISSIONS = [
  'dashboard:view',
  'employees:read',
  'employees:manage',
  'departments:read',
  'departments:manage',
  'shifts:read',
  'shifts:manage',
  'attendance:self',
  'attendance:read',
  'attendance:manage',
  'corrections:review',
  'reports:view',
  'reports:export',
  'cameras:read',
  'cameras:view_live',
  'cameras:manage',
  'sites:read',
  'sites:manage',
  'users:read',
  'users:manage',
  'roles:read',
  'roles:manage',
  'audit:read',
  'settings:read',
  'settings:manage',
] as const;
type PermissionKey = (typeof ALL_PERMISSIONS)[number];
const ROLE_PERMISSIONS: Record<Login, readonly PermissionKey[]> = {
  superadmin: ALL_PERMISSIONS,
  admin: ALL_PERMISSIONS.filter((key) => key !== 'roles:manage' && key !== 'settings:manage'),
  manager: [
    'dashboard:view',
    'employees:read',
    'departments:read',
    'shifts:read',
    'attendance:self',
    'attendance:read',
    'corrections:review',
    'reports:view',
    'reports:export',
  ],
  operator: ['dashboard:view', 'cameras:read', 'cameras:view_live', 'attendance:self'],
  employee: ['attendance:self'],
  auditor: [
    'dashboard:view',
    'employees:read',
    'departments:read',
    'shifts:read',
    'attendance:read',
    'reports:view',
    'cameras:read',
    'sites:read',
    'users:read',
    'roles:read',
    'audit:read',
    'settings:read',
  ],
};
/** Demo logins that have an employee record (`attendance:self` needs one). */
const HAS_EMPLOYEE: Login[] = ['manager', 'operator', 'employee'];

type Operation = {
  name: string;
  method: 'get' | 'post' | 'patch' | 'delete';
  path: (w: World) => string;
  body?: (w: World, login: Login) => object;
  /** Any of these permissions opens the endpoint … */
  anyOf: PermissionKey[];
  /** … all of these are needed in addition. */
  allOf?: PermissionKey[];
  /** `attendance:self` features additionally need a linked employee record. */
  needsEmployee?: boolean;
  idempotent?: boolean;
};

const RANGE = 'from=2026-12-01&to=2026-12-21';
const OPERATIONS: Operation[] = [
  {
    name: 'GET /departments',
    method: 'get',
    path: () => '/departments',
    anyOf: ['departments:read'],
  },
  {
    name: 'GET /departments/:id',
    method: 'get',
    path: (w) => `/departments/${w.department('Security')}`,
    anyOf: ['departments:read'],
  },
  {
    name: 'POST /departments',
    method: 'post',
    path: () => '/departments',
    body: (_w, login) => ({ name: `Created by ${login}` }),
    anyOf: ['departments:manage'],
  },
  {
    name: 'PATCH /departments/:id',
    method: 'patch',
    path: (w) => `/departments/${w.department('Administration')}`,
    body: () => ({ description: 'Back office' }),
    anyOf: ['departments:manage'],
  },
  {
    name: 'DELETE /departments/:id',
    method: 'delete',
    path: (w) => `/departments/${w.department('Administration')}`,
    anyOf: ['departments:manage'],
  },
  { name: 'GET /shifts', method: 'get', path: () => '/shifts', anyOf: ['shifts:read'] },
  {
    name: 'GET /shifts/:id',
    method: 'get',
    path: (w) => `/shifts/${w.shift('Day Shift')}`,
    anyOf: ['shifts:read'],
  },
  {
    name: 'POST /shifts',
    method: 'post',
    path: () => '/shifts',
    body: (_w, login) => ({
      name: `Shift of ${login}`,
      startLocalTime: '08:00',
      endLocalTime: '12:00',
      workDays: [1],
    }),
    anyOf: ['shifts:manage'],
  },
  {
    name: 'PATCH /shifts/:id',
    method: 'patch',
    path: (w) => `/shifts/${w.shift('Night Shift')}`,
    body: () => ({ lateGraceMinutes: 15 }),
    anyOf: ['shifts:manage'],
  },
  {
    name: 'DELETE /shifts/:id',
    method: 'delete',
    path: (w) => `/shifts/${w.shift('Day Shift')}`,
    anyOf: ['shifts:manage'],
  },
  { name: 'GET /employees', method: 'get', path: () => '/employees', anyOf: ['employees:read'] },
  {
    name: 'GET /employees/:id',
    method: 'get',
    path: (w) => `/employees/${w.employee('EMP-0004').id}`,
    anyOf: ['employees:read'],
  },
  {
    name: 'POST /employees',
    method: 'post',
    path: () => '/employees',
    body: (_w, login) => ({ employeeCode: `NEW-${login}`, firstName: 'New', lastName: 'Hire' }),
    anyOf: ['employees:manage'],
  },
  {
    name: 'PATCH /employees/:id',
    method: 'patch',
    path: (w) => `/employees/${w.employee('EMP-0004').id}`,
    body: () => ({ jobTitle: 'Coordinator' }),
    anyOf: ['employees:manage'],
  },
  {
    name: 'GET /employees/:id/shift-assignments',
    method: 'get',
    path: (w) => `/employees/${w.employee('EMP-0004').id}/shift-assignments`,
    anyOf: ['employees:read'],
  },
  {
    name: 'POST /employees/:id/shift-assignments',
    method: 'post',
    path: (w) => `/employees/${w.employee('EMP-0012').id}/shift-assignments`,
    body: (w) => ({ shiftId: w.shift('Day Shift'), effectiveFrom: '2027-06-01', effectiveTo: '2027-06-30' }),
    anyOf: ['employees:manage'],
  },
  {
    name: 'DELETE /employees/:id/shift-assignments/:id',
    method: 'delete',
    path: (w) => `/employees/${w.employee('EMP-0004').id}/shift-assignments/${randomUUID()}`,
    anyOf: ['employees:manage'],
  },
  {
    name: 'GET /attendance/me/today',
    method: 'get',
    path: () => '/attendance/me/today',
    anyOf: ['attendance:self'],
    needsEmployee: true,
  },
  {
    name: 'GET /attendance/me',
    method: 'get',
    path: () => '/attendance/me',
    anyOf: ['attendance:self'],
    needsEmployee: true,
  },
  {
    name: 'GET /attendance/me/summary',
    method: 'get',
    path: () => '/attendance/me/summary',
    anyOf: ['attendance:self'],
    needsEmployee: true,
  },
  {
    name: 'POST /attendance/check-in',
    method: 'post',
    path: () => '/attendance/check-in',
    body: () => ({}),
    anyOf: ['attendance:self'],
    needsEmployee: true,
    idempotent: true,
  },
  {
    name: 'POST /attendance/breaks/start',
    method: 'post',
    path: () => '/attendance/breaks/start',
    body: () => ({}),
    anyOf: ['attendance:self'],
    needsEmployee: true,
    idempotent: true,
  },
  {
    name: 'POST /attendance/breaks/end',
    method: 'post',
    path: () => '/attendance/breaks/end',
    body: () => ({}),
    anyOf: ['attendance:self'],
    needsEmployee: true,
    idempotent: true,
  },
  {
    name: 'POST /attendance/check-out',
    method: 'post',
    path: () => '/attendance/check-out',
    body: () => ({}),
    anyOf: ['attendance:self'],
    needsEmployee: true,
    idempotent: true,
  },
  {
    name: 'POST /attendance/corrections',
    method: 'post',
    path: () => '/attendance/corrections',
    body: () => ({
      localWorkDate: '2026-12-20',
      change: {
        type: 'ADD_SESSION',
        startedAt: instant('2026-12-20 10:00'),
        endedAt: instant('2026-12-20 11:00'),
      },
      reason: 'Worked on Sunday',
    }),
    anyOf: ['attendance:self'],
    needsEmployee: true,
  },
  { name: 'GET /attendance', method: 'get', path: () => '/attendance', anyOf: ['attendance:read'] },
  {
    name: 'POST /attendance/adjustments',
    method: 'post',
    path: () => '/attendance/adjustments',
    body: (w) => ({
      employeeId: w.employee('EMP-0011').id,
      change: {
        type: 'ADD_SESSION',
        startedAt: instant('2026-11-01 10:00'),
        endedAt: instant('2026-11-01 11:00'),
      },
      reason: 'Paper record',
    }),
    anyOf: ['attendance:manage'],
  },
  {
    name: 'POST /attendance/corrections/:id/approve',
    method: 'post',
    path: () => `/attendance/corrections/${randomUUID()}/approve`,
    body: () => ({}),
    anyOf: ['corrections:review'],
  },
  {
    name: 'POST /attendance/corrections/:id/reject',
    method: 'post',
    path: () => `/attendance/corrections/${randomUUID()}/reject`,
    body: () => ({ note: 'No' }),
    anyOf: ['corrections:review'],
  },
  {
    name: 'GET /attendance/corrections?scope=review',
    method: 'get',
    path: () => '/attendance/corrections?scope=review',
    anyOf: ['corrections:review'],
  },
  {
    name: 'GET /dashboard/summary',
    method: 'get',
    path: () => '/dashboard/summary',
    anyOf: ['dashboard:view'],
  },
  {
    name: 'GET /reports/attendance',
    method: 'get',
    path: () => `/reports/attendance?${RANGE}`,
    anyOf: ['reports:view'],
  },
  {
    name: 'GET /reports/working-hours',
    method: 'get',
    path: () => `/reports/working-hours?${RANGE}`,
    anyOf: ['reports:view'],
  },
  {
    name: 'GET /reports/camera-health',
    method: 'get',
    path: () => `/reports/camera-health?${RANGE}`,
    anyOf: ['reports:view'],
    allOf: ['cameras:read'],
  },
  {
    name: 'POST /reports/exports (attendance)',
    method: 'post',
    path: () => '/reports/exports',
    body: () => ({ report: 'attendance', filters: { from: '2026-12-01', to: '2026-12-21' } }),
    anyOf: ['reports:export'],
  },
  {
    name: 'POST /reports/exports (camera-health)',
    method: 'post',
    path: () => '/reports/exports',
    body: () => ({ report: 'camera-health', filters: { from: '2026-12-01', to: '2026-12-21' } }),
    anyOf: ['reports:export'],
    allOf: ['cameras:read'],
  },
  { name: 'GET /audit-logs', method: 'get', path: () => '/audit-logs', anyOf: ['audit:read'] },
  { name: 'GET /organization', method: 'get', path: () => '/organization', anyOf: ['settings:read'] },
  {
    name: 'PATCH /organization',
    method: 'patch',
    path: () => '/organization',
    body: () => ({ settings: { cameraNoticeText: 'CCTV in operation' } }),
    anyOf: ['settings:manage'],
  },
  { name: 'GET /permissions', method: 'get', path: () => '/permissions', anyOf: ['roles:read'] },
  { name: 'GET /roles', method: 'get', path: () => '/roles', anyOf: ['roles:read', 'users:read'] },
  {
    name: 'GET /roles/:id',
    method: 'get',
    path: (w) => `/roles/${w.role('EMPLOYEE')}`,
    anyOf: ['roles:read'],
  },
  {
    name: 'POST /roles',
    method: 'post',
    path: () => '/roles',
    body: (_w, login) => ({ name: `Role of ${login}`, dataScope: 'SELF', permissions: [] }),
    anyOf: ['roles:manage'],
  },
  { name: 'GET /users', method: 'get', path: () => '/users', anyOf: ['users:read'] },
  {
    name: 'GET /users/:id',
    method: 'get',
    path: (w) => `/users/${w.users.employee.id}`,
    anyOf: ['users:read'],
  },
  {
    name: 'POST /users/:id/reset-mfa',
    method: 'post',
    path: (w) => `/users/${w.users.employee.id}/reset-mfa`,
    anyOf: ['users:manage'],
  },
  {
    name: 'GET /sites',
    method: 'get',
    path: () => '/sites',
    anyOf: ['sites:read', 'cameras:read', 'employees:read', 'users:read'],
  },
  {
    name: 'GET /sites/:id',
    method: 'get',
    path: (w) => `/sites/${w.site('Head Office')}`,
    anyOf: ['sites:read', 'cameras:read', 'employees:read', 'users:read'],
  },
  {
    name: 'POST /sites',
    method: 'post',
    path: () => '/sites',
    body: (_w, login) => ({ name: `Site of ${login}` }),
    anyOf: ['sites:manage'],
  },
  {
    name: 'PATCH /sites/:id',
    method: 'patch',
    path: (w) => `/sites/${w.site('Warehouse')}`,
    body: () => ({ address: 'Plot 9, Industrial Area' }),
    anyOf: ['sites:manage'],
  },
];

describe('API contract conformance — permissions of the system roles (§3)', () => {
  it(
    'every workforce, reporting and settings endpoint answers 403 exactly when the role lacks the stated permission',
    async () => {
      const w = await world('master-data');
      const contract = new ContractCheck();
      const outcomes: string[] = [];

      for (const operation of OPERATIONS) {
        for (const login of LOGINS) {
          const held = ROLE_PERMISSIONS[login];
          const permitted =
            operation.anyOf.some((key) => held.includes(key)) &&
            (operation.allOf ?? []).every((key) => held.includes(key)) &&
            (!operation.needsEmployee || HAS_EMPLOYEE.includes(login));
          const request = w.as[login].request(operation.method, `${API}${operation.path(w)}`);
          if (operation.body) void request.send(operation.body(w, login));
          if (operation.idempotent) void request.set('Idempotency-Key', randomUUID());
          const response = await request;
          const label = `${operation.name} as ${login}`;
          if (permitted) {
            // Allowed: anything but an authentication / authorization failure (a 404 for a made-up
            // id or a 409 for the state of the fixture still proves the gate was passed).
            if (response.status === 401 || response.status === 403 || response.status >= 500) {
              outcomes.push(
                `${label}: expected to be allowed, got ${response.status} ${JSON.stringify(response.body)}`,
              );
            }
          } else if (response.status !== 403) {
            outcomes.push(`${label}: expected 403 FORBIDDEN, got ${response.status}`);
          } else {
            contract.error(label, response, 403, 'FORBIDDEN');
          }
        }
        // Without a session every one of them is a 401 (never a 403 or a 404).
        const anonymous = new ApiClient();
        await anonymous.fetchCsrf();
        const request = anonymous.request(operation.method, `${API}${operation.path(w)}`);
        if (operation.body) void request.send(operation.body(w, 'employee'));
        contract.error(`${operation.name} without a session`, await request, 401, 'UNAUTHENTICATED');
      }
      expect(outcomes).toEqual([]);
      contract.assertClean();
    },
    TIMEOUT,
  );
});
