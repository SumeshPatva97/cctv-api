import { describe, expect, it } from 'vitest';
import { LOCKOUT_SECONDS, MAX_FAILED_LOGINS } from '../../src/modules/auth/auth.service';
import { meSchema } from '../../src/modules/auth/auth.schema';
import { ApiClient, app, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import {
  TEST_PASSWORD,
  createEmployee,
  createOrganization,
  createSite,
  createUserWithRole,
} from '../helpers/factories';
import supertest from 'supertest';

const LOGIN = '/api/v1/auth/login';

function setCookieLines(response: supertest.Response): string[] {
  const header = response.headers['set-cookie'] as string | string[] | undefined;
  return header === undefined ? [] : Array.isArray(header) ? header : [header];
}

describe('GET /auth/csrf', () => {
  it('issues a readable CSRF cookie and returns the same token', async () => {
    const response = await supertest(app).get('/api/v1/auth/csrf').expect(200);
    const token = (response.body as { data: { csrfToken: string } }).data.csrfToken;
    expect(token).toMatch(/^[\w-]+\.[0-9a-f]{64}$/);

    const cookie = setCookieLines(response).find((line) => line.startsWith('cctv_csrf='));
    expect(cookie).toBeDefined();
    expect(cookie).toContain(`cctv_csrf=${token}`);
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toContain('HttpOnly'); // must be readable by the web app
  });

  it('is idempotent: a valid cookie is kept so other tabs are not invalidated', async () => {
    const client = new ApiClient();
    const first = await client.fetchCsrf();
    const second = await client.fetchCsrf();
    expect(second).toBe(first);
  });

  it('replaces a forged cookie', async () => {
    const client = new ApiClient();
    client.setCookie('cctv_csrf', 'forged.token');
    const token = await client.fetchCsrf();
    expect(token).not.toBe('forged.token');
  });
});

describe('POST /auth/login', () => {
  it('signs in, sets the three cookies with the contract flags and returns Me', async () => {
    const org = await createOrganization({ name: 'Acme', timezone: 'Asia/Kolkata' });
    const site = await createSite(org.organization.id);
    const user = await createUserWithRole(org, 'MANAGER', {
      email: 'manager@acme.test',
      fullName: 'Mona Manager',
    });
    const employee = await createEmployee(org.organization.id, { userId: user.id, siteId: site.id });

    const client = new ApiClient();
    const response = await client.login('Manager@Acme.test'); // e-mail is case-insensitive
    expect(response.status).toBe(200);

    const me = meSchema.parse((response.body as { data: { user: unknown } }).data.user);
    expect(me).toMatchObject({
      id: user.id,
      email: 'manager@acme.test',
      fullName: 'Mona Manager',
      organization: { id: org.organization.id, name: 'Acme', timezone: 'Asia/Kolkata' },
      roles: [{ id: org.roles.MANAGER.id, key: 'MANAGER', name: 'Manager', siteId: null, dataScope: 'TEAM' }],
      employee: { id: employee.id, employeeCode: employee.employeeCode, siteId: site.id, departmentId: null },
      mfaEnabled: false,
      mfaEnrollmentRequired: false,
      mustChangePassword: false,
    });
    expect(me.permissions).toEqual(
      [
        'attendance:read',
        'attendance:self',
        'corrections:review',
        'dashboard:view',
        'departments:read',
        'employees:read',
        'reports:export',
        'reports:view',
        'shifts:read',
      ].sort(),
    );

    const cookies = setCookieLines(response);
    const access = cookies.find((line) => line.startsWith('cctv_at='));
    const refresh = cookies.find((line) => line.startsWith('cctv_rt='));
    expect(access).toMatch(/HttpOnly/);
    expect(access).toMatch(/Path=\/(;|$)/);
    expect(access).toMatch(/SameSite=Lax/);
    expect(access).toMatch(/Max-Age=900/);
    expect(refresh).toMatch(/HttpOnly/);
    expect(refresh).toMatch(/Path=\/api\/v1\/auth/);
    expect(refresh).toMatch(/SameSite=Lax/);
    expect(refresh).toMatch(/Max-Age=(604800|6047\d\d)(;|$)/); // 7 days (minus elapsed milliseconds)
    // The response body never carries tokens.
    expect(JSON.stringify(response.body)).not.toContain(client.cookie('cctv_rt'));

    // Only a keyed hash of the refresh token is stored.
    const session = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
    expect(session.refreshTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(session.refreshTokenHash).not.toBe(client.cookie('cctv_rt'));

    const reloaded = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reloaded.lastLoginAt).not.toBeNull();

    const [audit] = await auditRows(org.organization.id, 'auth.login_succeeded');
    expect(audit).toMatchObject({ actorUserId: user.id, entityType: 'session', entityId: session.id });
    expect(audit?.requestId).toBe(response.headers['x-request-id']);
    expect(audit?.ipAddress).toBeTruthy();

    await client.get('/api/v1/auth/me').expect(200);
  });

  it('rejects a wrong password and an unknown e-mail identically (401 INVALID_CREDENTIALS)', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const client = new ApiClient();

    const wrongPassword = await client.login(user.email, 'not-the-password');
    const unknownEmail = await client.login('nobody@nowhere.test', 'not-the-password');

    for (const response of [wrongPassword, unknownEmail]) {
      expect(response.status).toBe(401);
      const body = response.body as ErrorBody;
      expect(body.error.code).toBe('INVALID_CREDENTIALS');
      expect(body.error.message).toBe('Invalid email or password');
      expect(setCookieLines(response).some((line) => line.startsWith('cctv_at='))).toBe(false);
    }

    const failures = await auditRows(org.organization.id, 'auth.login_failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ actorUserId: user.id, entityId: user.id });
    expect(failures[0]?.metadata).toMatchObject({ reason: 'invalid_password', failedAttempts: 1 });
  });

  it('validates the body with the standard error envelope', async () => {
    const client = new ApiClient();
    await client.fetchCsrf();
    const response = await client.post(LOGIN, { email: 'not-an-email' }).expect(400);
    const body = response.body as ErrorBody;
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toBe('Request validation failed');
    expect(body.error.requestId).toBe(response.headers['x-request-id']);
    expect(body.error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'email' }),
        expect.objectContaining({ path: 'password' }),
      ]),
    );
  });

  it(`locks the account after ${MAX_FAILED_LOGINS} consecutive failures (423 ACCOUNT_LOCKED)`, async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const client = new ApiClient();

    for (let attempt = 1; attempt < MAX_FAILED_LOGINS; attempt += 1) {
      const response = await client.login(user.email, 'wrong-password');
      expect(response.status).toBe(401);
    }
    const locking = await client.login(user.email, 'wrong-password');
    expect(locking.status).toBe(423);
    const body = locking.body as ErrorBody;
    expect(body.error.code).toBe('ACCOUNT_LOCKED');
    expect(body.error.details[0]).toEqual({ retryAfterSeconds: LOCKOUT_SECONDS });
    expect(locking.headers['retry-after']).toBe(String(LOCKOUT_SECONDS));

    // Even the correct password is refused while the lock is active.
    const correct = await client.login(user.email, TEST_PASSWORD);
    expect(correct.status).toBe(423);
    const remaining = (correct.body as ErrorBody).error.details[0]?.retryAfterSeconds as number;
    expect(remaining).toBeGreaterThan(LOCKOUT_SECONDS - 30);
    expect(remaining).toBeLessThanOrEqual(LOCKOUT_SECONDS);

    const locked = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(locked.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(await auditRows(org.organization.id, 'auth.account_locked')).toHaveLength(1);
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);

    // Once the lock has run out the user can sign in again and the counters are cleared.
    await prisma.user.update({ where: { id: user.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    const afterLock = await client.login(user.email, TEST_PASSWORD);
    expect(afterLock.status).toBe(200);
    const cleared = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(cleared).toMatchObject({ failedLoginCount: 0, lockedUntil: null });
  });

  it('resets the failure counter after a successful login', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const client = new ApiClient();

    for (let attempt = 1; attempt < MAX_FAILED_LOGINS; attempt += 1) {
      await client.login(user.email, 'wrong-password');
    }
    expect((await client.login(user.email, TEST_PASSWORD)).status).toBe(200);
    // Four more failures are tolerated again — the earlier ones no longer count.
    for (let attempt = 1; attempt < MAX_FAILED_LOGINS; attempt += 1) {
      expect((await client.login(user.email, 'wrong-password')).status).toBe(401);
    }
  });

  it('rate-limits login attempts per IP (429 RATE_LIMITED with Retry-After)', async () => {
    const limit = Number(process.env.RATE_LIMIT_LOGIN_MAX);
    const client = new ApiClient();
    await client.fetchCsrf();

    for (let attempt = 1; attempt <= limit; attempt += 1) {
      const response = await client.post(LOGIN, {
        email: `ghost${attempt}@nowhere.test`,
        password: 'whatever-123',
      });
      expect(response.status).toBe(401);
    }
    const limited = await client.post(LOGIN, { email: 'ghost@nowhere.test', password: 'whatever-123' });
    expect(limited.status).toBe(429);
    const body = limited.body as ErrorBody;
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.requestId).toBe(limited.headers['x-request-id']);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(body.error.details[0]?.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('rejects a disabled account without revealing its status', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE', { status: 'DISABLED' });
    const response = await new ApiClient().login(user.email);
    expect(response.status).toBe(401);
    expect((response.body as ErrorBody).error.code).toBe('INVALID_CREDENTIALS');
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
    const [failure] = await auditRows(org.organization.id, 'auth.login_failed');
    expect(failure?.metadata).toMatchObject({ reason: 'user_disabled' });
  });

  it('rejects users of a suspended organization', async () => {
    const org = await createOrganization({ status: 'SUSPENDED' });
    const user = await createUserWithRole(org, 'ADMIN');
    const response = await new ApiClient().login(user.email);
    expect(response.status).toBe(403);
    expect((response.body as ErrorBody).error.code).toBe('FORBIDDEN');
  });
});
