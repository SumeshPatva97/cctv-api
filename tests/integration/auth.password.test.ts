import { describe, expect, it } from 'vitest';
import { verifyPassword } from '../../src/common/auth/password';
import { ApiClient, loginAs, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import { TEST_PASSWORD, createOrganization, createUserWithRole } from '../helpers/factories';

const CHANGE = '/api/v1/auth/change-password';
const NEW_PASSWORD = 'A-brand-new-passphrase-42';
const errorCode = (response: { body: unknown }) => (response.body as ErrorBody).error.code;

describe('POST /auth/change-password', () => {
  it('changes the password, keeps the current session and revokes every other one', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const current = await loginAs(user);
    const otherDevice = await loginAs(user);
    const thirdDevice = await loginAs(user);

    await current.post(CHANGE, { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD }).expect(204);

    await current.get('/api/v1/auth/me').expect(200);
    expect(errorCode(await otherDevice.get('/api/v1/auth/me').expect(401))).toBe('SESSION_REVOKED');
    expect(errorCode(await thirdDevice.post('/api/v1/auth/refresh').expect(401))).toBe('SESSION_REVOKED');

    const sessions = await prisma.session.findMany({ where: { userId: user.id } });
    expect(sessions.filter((session) => session.revokedAt === null).map((session) => session.id)).toEqual([
      current.sessionId,
    ]);
    expect(sessions.filter((session) => session.revokedAt !== null).map((s) => s.revokedReason)).toEqual([
      'password_changed',
      'password_changed',
    ]);

    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(row.passwordHash, NEW_PASSWORD)).toBe(true);

    expect((await new ApiClient().login(user.email, TEST_PASSWORD)).status).toBe(401);
    expect((await new ApiClient().login(user.email, NEW_PASSWORD)).status).toBe(200);

    const [audit] = await auditRows(org.organization.id, 'auth.password_changed');
    expect(audit).toMatchObject({ actorUserId: user.id, entityType: 'user', entityId: user.id });
    expect(audit?.metadata).toEqual({ revokedSessions: 2 });
    // Passwords never reach the audit trail.
    expect(JSON.stringify(await auditRows(org.organization.id))).not.toContain(NEW_PASSWORD);
  });

  it('rejects a wrong current password, a weak password and an unchanged password', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'EMPLOYEE'));

    const wrong = await client
      .post(CHANGE, { currentPassword: 'guess', newPassword: NEW_PASSWORD })
      .expect(401);
    expect(errorCode(wrong)).toBe('INVALID_CREDENTIALS');

    const short = await client
      .post(CHANGE, { currentPassword: TEST_PASSWORD, newPassword: 'short' })
      .expect(400);
    expect((short.body as ErrorBody).error.details).toEqual([
      expect.objectContaining({ path: 'newPassword', message: 'Password must be at least 10 characters' }),
    ]);

    const long = await client
      .post(CHANGE, { currentPassword: TEST_PASSWORD, newPassword: 'x'.repeat(129) })
      .expect(400);
    expect((long.body as ErrorBody).error.details[0]).toMatchObject({ path: 'newPassword' });

    const same = await client
      .post(CHANGE, { currentPassword: TEST_PASSWORD, newPassword: TEST_PASSWORD })
      .expect(400);
    expect(errorCode(same)).toBe('VALIDATION_ERROR');
  });

  it('rate-limits repeated wrong guesses of the current password per user', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'EMPLOYEE'));
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      await client
        .post(CHANGE, { currentPassword: `guess-${attempt}`, newPassword: NEW_PASSWORD })
        .expect(401);
    }
    const limited = await client.post(CHANGE, { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD });
    expect(limited.status).toBe(429);
    expect(errorCode(limited)).toBe('RATE_LIMITED');
  });
});

describe('PASSWORD_CHANGE_REQUIRED gate', () => {
  it('allows only /auth/* until the password has been changed', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'SUPER_ADMIN', { mustChangePassword: true });

    const client = new ApiClient();
    const login = await client.login(user.email);
    expect(login.status).toBe(200);
    expect(
      (login.body as { data: { user: { mustChangePassword: boolean } } }).data.user.mustChangePassword,
    ).toBe(true);

    for (const path of ['/api/v1/sites', '/api/v1/users', '/api/v1/organization', '/api/v1/audit-logs']) {
      expect(errorCode(await client.get(path).expect(403))).toBe('PASSWORD_CHANGE_REQUIRED');
    }
    expect(errorCode(await client.post('/api/v1/sites', { name: 'Nope' }).expect(403))).toBe(
      'PASSWORD_CHANGE_REQUIRED',
    );

    await client.get('/api/v1/auth/me').expect(200);
    await client.post(CHANGE, { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD }).expect(204);

    await client.get('/api/v1/sites').expect(200);
    const me = await client.get('/api/v1/auth/me').expect(200);
    expect((me.body as { data: { mustChangePassword: boolean } }).data.mustChangePassword).toBe(false);
  });

  it('takes precedence over the MFA enrolment gate', async () => {
    const org = await createOrganization({ settings: { enforceMfaForPrivilegedRoles: true } });
    const user = await createUserWithRole(org, 'ADMIN', { mustChangePassword: true });
    const client = await loginAs(user);

    expect(errorCode(await client.get('/api/v1/sites').expect(403))).toBe('PASSWORD_CHANGE_REQUIRED');
    await client.post(CHANGE, { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD }).expect(204);
    expect(errorCode(await client.get('/api/v1/sites').expect(403))).toBe('MFA_ENROLLMENT_REQUIRED');
  });
});
