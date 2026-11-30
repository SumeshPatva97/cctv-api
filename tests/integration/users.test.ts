import { describe, expect, it } from 'vitest';
import { verifyPassword } from '../../src/common/auth/password';
import { userSchema } from '../../src/modules/users/users.schema';
import { ApiClient, loginAs, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import {
  TEST_PASSWORD,
  createEmployee,
  createOrganization,
  createRole,
  createSite,
  createUser,
  createUserWithRole,
} from '../helpers/factories';

const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error;
const dataOf = <T>(response: { body: unknown }) => (response.body as { data: T }).data;

async function setup() {
  const org = await createOrganization();
  const superAdmin = await createUserWithRole(org, 'SUPER_ADMIN', { fullName: 'Zed Root' });
  const client = await loginAs(superAdmin);
  return { org, superAdmin, client };
}

describe('GET /users', () => {
  it('lists users with roles and employee, paginated and sorted', async () => {
    const { org, superAdmin, client } = await setup();
    const site = await createSite(org.organization.id);
    const alice = await createUser(org.organization.id, {
      fullName: 'Alice Operator',
      email: 'alice@users.test',
      grants: [{ roleId: org.roles.SECURITY_OPERATOR.id, siteId: site.id }],
    });
    const employee = await createEmployee(org.organization.id, {
      userId: alice.id,
      firstName: 'Alice',
      lastName: 'Operator',
    });
    await createUserWithRole(org, 'EMPLOYEE', {
      fullName: 'Bob Guard',
      email: 'bob@users.test',
      status: 'DISABLED',
    });

    const response = await client.get('/api/v1/users').expect(200);
    const body = response.body as { data: unknown[]; meta: unknown };
    expect(body.meta).toEqual({ page: 1, pageSize: 20, total: 3, totalPages: 1 });
    const users = body.data.map((row) => userSchema.parse(row));
    expect(users.map((user) => user.fullName)).toEqual(['Alice Operator', 'Bob Guard', 'Zed Root']);
    expect(users[0]).toMatchObject({
      id: alice.id,
      email: 'alice@users.test',
      status: 'ACTIVE',
      mfaEnabled: false,
      mustChangePassword: false,
      lastLoginAt: null,
      roles: [
        {
          id: org.roles.SECURITY_OPERATOR.id,
          key: 'SECURITY_OPERATOR',
          name: 'Security Operator',
          siteId: site.id,
        },
      ],
      employee: {
        id: employee.id,
        employeeCode: employee.employeeCode,
        firstName: 'Alice',
        lastName: 'Operator',
      },
    });
    // Secrets never leave the API.
    expect(JSON.stringify(response.body)).not.toMatch(/passwordHash|password_hash|mfaSecret|argon2/i);

    const page2 = await client.get('/api/v1/users?page=2&pageSize=2&sort=fullName:desc').expect(200);
    expect((page2.body as { meta: unknown }).meta).toEqual({ page: 2, pageSize: 2, total: 3, totalPages: 2 });
    expect(dataOf<Array<{ fullName: string }>>(page2).map((u) => u.fullName)).toEqual(['Alice Operator']);

    const names = async (query: string) =>
      dataOf<Array<{ fullName: string }>>(await client.get(`/api/v1/users?${query}`).expect(200)).map(
        (u) => u.fullName,
      );
    expect(await names('q=BOB')).toEqual(['Bob Guard']);
    expect(await names('q=alice@users')).toEqual(['Alice Operator']);
    expect(await names('status=DISABLED')).toEqual(['Bob Guard']);
    expect(await names(`roleId=${org.roles.SUPER_ADMIN.id}`)).toEqual([superAdmin.fullName]);
  });

  it('validates list parameters', async () => {
    const { client } = await setup();
    for (const query of [
      'pageSize=101',
      'page=0',
      'sort=passwordHash:asc',
      'sort=email:sideways',
      'status=GONE',
      'roleId=nope',
    ]) {
      const response = await client.get(`/api/v1/users?${query}`).expect(400);
      expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    }
  });
});

describe('POST /users', () => {
  it('creates a user that must change the password, with grants and employee link', async () => {
    const { org, superAdmin, client } = await setup();
    const site = await createSite(org.organization.id);
    const employee = await createEmployee(org.organization.id);

    const response = await client
      .post('/api/v1/users', {
        email: 'New.Hire@Users.Test',
        fullName: '  New Hire  ',
        password: 'Initial-Password-1',
        roles: [
          { roleId: org.roles.EMPLOYEE.id, siteId: null },
          { roleId: org.roles.SECURITY_OPERATOR.id, siteId: site.id },
        ],
        employeeId: employee.id,
      })
      .expect(201);

    const user = userSchema.parse(dataOf(response));
    expect(user).toMatchObject({
      email: 'new.hire@users.test',
      fullName: 'New Hire',
      status: 'ACTIVE',
      mustChangePassword: true,
      employee: { id: employee.id },
    });
    expect(user.roles).toEqual(
      expect.arrayContaining([
        { id: org.roles.EMPLOYEE.id, key: 'EMPLOYEE', name: 'Employee', siteId: null },
        {
          id: org.roles.SECURITY_OPERATOR.id,
          key: 'SECURITY_OPERATOR',
          name: 'Security Operator',
          siteId: site.id,
        },
      ]),
    );

    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.organizationId).toBe(org.organization.id);
    expect(row.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(row.passwordHash, 'Initial-Password-1')).toBe(true);

    const [audit] = await auditRows(org.organization.id, 'user.created');
    expect(audit).toMatchObject({ actorUserId: superAdmin.id, entityType: 'user', entityId: user.id });
    expect(audit?.requestId).toBe(response.headers['x-request-id']);
    expect(JSON.stringify(audit?.metadata)).not.toMatch(/Initial-Password-1|argon2/);

    // The new user can sign in but is gated until the password is changed.
    const fresh = new ApiClient();
    expect((await fresh.login('new.hire@users.test', 'Initial-Password-1')).status).toBe(200);
    expect(errorOf(await fresh.get('/api/v1/sites').expect(403)).code).toBe('PASSWORD_CHANGE_REQUIRED');
  });

  it('rejects duplicates, weak passwords, duplicate grants and already linked employees', async () => {
    const { org, client } = await setup();
    const existing = await createUserWithRole(org, 'EMPLOYEE', { email: 'taken@users.test' });
    const linked = await createEmployee(org.organization.id, { userId: existing.id });
    const base = {
      fullName: 'X',
      password: 'Initial-Password-1',
      roles: [{ roleId: org.roles.EMPLOYEE.id, siteId: null }],
    };

    const duplicate = await client.post('/api/v1/users', { ...base, email: 'TAKEN@users.test' }).expect(409);
    expect(errorOf(duplicate)).toMatchObject({
      code: 'CONFLICT',
      details: [{ path: 'email', message: 'Must be unique' }],
    });

    const weak = await client
      .post('/api/v1/users', { ...base, email: 'a@users.test', password: 'short' })
      .expect(400);
    expect(errorOf(weak).details[0]).toMatchObject({ path: 'password' });

    const twice = await client
      .post('/api/v1/users', { ...base, email: 'b@users.test', roles: [...base.roles, ...base.roles] })
      .expect(400);
    expect(errorOf(twice).details[0]).toMatchObject({ path: 'roles.1', message: 'Duplicate role grant' });

    const unknownField = await client
      .post('/api/v1/users', { ...base, email: 'c@users.test', isAdmin: true })
      .expect(400);
    expect(errorOf(unknownField).code).toBe('VALIDATION_ERROR');

    const alreadyLinked = await client
      .post('/api/v1/users', { ...base, email: 'd@users.test', employeeId: linked.id })
      .expect(409);
    expect(errorOf(alreadyLinked).details[0]).toMatchObject({ path: 'employeeId' });
    // The failed request left nothing behind (transaction rolled back).
    expect(await prisma.user.count({ where: { email: 'd@users.test' } })).toBe(0);
  });
});

describe('PATCH /users/:userId', () => {
  it('updates the name and employee link without touching sessions', async () => {
    const { org, client } = await setup();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const session = await loginAs(user);
    const first = await createEmployee(org.organization.id);
    const second = await createEmployee(org.organization.id);

    const linked = await client
      .patch(`/api/v1/users/${user.id}`, { fullName: 'Renamed', employeeId: first.id })
      .expect(200);
    expect(dataOf<{ fullName: string; employee: { id: string } }>(linked)).toMatchObject({
      fullName: 'Renamed',
      employee: { id: first.id },
    });

    await client.patch(`/api/v1/users/${user.id}`, { employeeId: second.id }).expect(200);
    expect((await prisma.employee.findUniqueOrThrow({ where: { id: first.id } })).userId).toBeNull();
    expect((await prisma.employee.findUniqueOrThrow({ where: { id: second.id } })).userId).toBe(user.id);

    const unlinked = await client.patch(`/api/v1/users/${user.id}`, { employeeId: null }).expect(200);
    expect(dataOf<{ employee: unknown }>(unlinked).employee).toBeNull();

    await session.get('/api/v1/auth/me').expect(200); // still signed in
    expect(await auditRows(org.organization.id, 'user.updated')).toHaveLength(3);
    expect(errorOf(await client.patch(`/api/v1/users/${user.id}`, {}).expect(400)).code).toBe(
      'VALIDATION_ERROR',
    );
  });

  it('disabling a user revokes all of their sessions immediately', async () => {
    const { org, superAdmin, client } = await setup();
    const user = await createUserWithRole(org, 'MANAGER');
    const laptop = await loginAs(user);
    const phone = await loginAs(user);
    await laptop.get('/api/v1/auth/me').expect(200);

    const response = await client.patch(`/api/v1/users/${user.id}`, { status: 'DISABLED' }).expect(200);
    expect(dataOf<{ status: string }>(response).status).toBe('DISABLED');

    expect(errorOf(await laptop.get('/api/v1/auth/me').expect(401)).code).toBe('SESSION_REVOKED');
    expect(errorOf(await phone.post('/api/v1/auth/refresh').expect(401)).code).toBe('SESSION_REVOKED');
    const sessions = await prisma.session.findMany({ where: { userId: user.id } });
    expect(
      sessions.every((session) => session.revokedAt !== null && session.revokedReason === 'user_disabled'),
    ).toBe(true);
    expect((await new ApiClient().login(user.email)).status).toBe(401);

    const [audit] = await auditRows(org.organization.id, 'user.disabled');
    expect(audit).toMatchObject({ actorUserId: superAdmin.id, entityId: user.id });
    expect(audit?.metadata).toMatchObject({
      before: { status: 'ACTIVE' },
      after: { status: 'DISABLED' },
      revokedSessions: 2,
    });

    // Re-enabling does not resurrect old sessions.
    await client.patch(`/api/v1/users/${user.id}`, { status: 'ACTIVE' }).expect(200);
    expect(errorOf(await laptop.get('/api/v1/auth/me').expect(401)).code).toBe('SESSION_REVOKED');
    expect((await new ApiClient().login(user.email)).status).toBe(200);
    expect(await auditRows(org.organization.id, 'user.enabled')).toHaveLength(1);
  });

  it('changing role grants revokes sessions; resubmitting the same grants does not', async () => {
    const { org, client } = await setup();
    const site = await createSite(org.organization.id);
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const session = await loginAs(user);

    const unchanged = { roles: [{ roleId: org.roles.EMPLOYEE.id, siteId: null }] };
    await client.patch(`/api/v1/users/${user.id}`, unchanged).expect(200);
    await session.get('/api/v1/auth/me').expect(200);
    expect(await auditRows(org.organization.id, 'user.roles_changed')).toHaveLength(0);

    const response = await client
      .patch(`/api/v1/users/${user.id}`, {
        roles: [
          { roleId: org.roles.EMPLOYEE.id, siteId: null },
          { roleId: org.roles.SECURITY_OPERATOR.id, siteId: site.id },
        ],
      })
      .expect(200);
    expect(dataOf<{ roles: unknown[] }>(response).roles).toHaveLength(2);
    expect(errorOf(await session.get('/api/v1/auth/me').expect(401)).code).toBe('SESSION_REVOKED');

    const [audit] = await auditRows(org.organization.id, 'user.roles_changed');
    expect(audit?.metadata).toMatchObject({
      before: [{ roleId: org.roles.EMPLOYEE.id, roleName: 'Employee', siteId: null }],
      revokedSessions: 1,
    });
    expect((audit?.metadata as { after: unknown[] }).after).toHaveLength(2);

    // After signing in again the new grants are effective.
    const again = await loginAs(user);
    const me = dataOf<{ permissions: string[] }>(await again.get('/api/v1/auth/me').expect(200));
    expect(me.permissions).toContain('cameras:read');
  });

  it('protects against self-lockout and losing the last super admin (409)', async () => {
    const { org, superAdmin, client } = await setup();

    const disableSelf = await client
      .patch(`/api/v1/users/${superAdmin.id}`, { status: 'DISABLED' })
      .expect(409);
    expect(errorOf(disableSelf)).toMatchObject({
      code: 'CONFLICT',
      message: 'You cannot disable your own account',
    });

    const dropOwnGrant = await client
      .patch(`/api/v1/users/${superAdmin.id}`, { roles: [{ roleId: org.roles.ADMIN.id, siteId: null }] })
      .expect(409);
    expect(errorOf(dropOwnGrant).message).toBe('You cannot remove your own last SUPER_ADMIN grant');

    // A second super admin exists but is disabled → the caller is still the last ACTIVE one.
    const second = await createUserWithRole(org, 'SUPER_ADMIN', { status: 'DISABLED' });
    await client.patch(`/api/v1/users/${superAdmin.id}`, { roles: [] }).expect(409);

    // With a second ACTIVE super admin, that one can be demoted or disabled…
    await client.patch(`/api/v1/users/${second.id}`, { status: 'ACTIVE' }).expect(200);
    await client.patch(`/api/v1/users/${second.id}`, { status: 'DISABLED' }).expect(200);
    await client.patch(`/api/v1/users/${second.id}`, { status: 'ACTIVE' }).expect(200);

    // …and `second` cannot take the only other super admin down either once it is alone.
    const secondClient = await loginAs(second);
    await secondClient.patch(`/api/v1/users/${superAdmin.id}`, { status: 'DISABLED' }).expect(200);
    const lastOne = await secondClient
      .patch(`/api/v1/users/${second.id}`, {
        roles: [
          { roleId: org.roles.SUPER_ADMIN.id, siteId: null },
          { roleId: org.roles.ADMIN.id, siteId: null },
        ],
      })
      .expect(200); // adding a role keeps SUPER_ADMIN → fine (but revokes the caller's own sessions)
    expect(dataOf<{ roles: unknown[] }>(lastOne).roles).toHaveLength(2);

    expect(
      await prisma.user.count({
        where: {
          organizationId: org.organization.id,
          status: 'ACTIVE',
          userRoles: { some: { role: { key: 'SUPER_ADMIN' }, siteId: null } },
        },
      }),
    ).toBe(1);
  });

  it('refuses to leave the organization with zero active super admins through another user', async () => {
    const org = await createOrganization();
    const onlySuperAdmin = await createUserWithRole(org, 'SUPER_ADMIN');
    // A custom role holding everything lets this user pass every other guard.
    const everything = await createRole(org.organization.id, {
      permissions: (await prisma.permission.findMany()).map((p) => p.key) as never,
    });
    const operator = await createUser(org.organization.id, { grants: [{ roleId: everything.id }] });
    const client = await loginAs(operator);

    const disable = await client
      .patch(`/api/v1/users/${onlySuperAdmin.id}`, { status: 'DISABLED' })
      .expect(409);
    expect(errorOf(disable).message).toBe('The organization must keep at least one active super admin');
    const demote = await client
      .patch(`/api/v1/users/${onlySuperAdmin.id}`, { roles: [{ roleId: org.roles.ADMIN.id, siteId: null }] })
      .expect(409);
    expect(errorOf(demote).code).toBe('CONFLICT');

    const row = await prisma.user.findUniqueOrThrow({
      where: { id: onlySuperAdmin.id },
      include: { userRoles: true },
    });
    expect(row.status).toBe('ACTIVE');
    expect(row.userRoles.map((grant) => grant.roleId)).toEqual([org.roles.SUPER_ADMIN.id]);
  });
});

describe('privilege ceiling of users:manage', () => {
  it('an ADMIN cannot grant SUPER_ADMIN, nor manage a super admin', async () => {
    const { org, superAdmin } = await setup();
    const admin = await createUserWithRole(org, 'ADMIN');
    const client = await loginAs(admin);
    const colleague = await createUserWithRole(org, 'EMPLOYEE');

    const escalateSelf = await client
      .patch(`/api/v1/users/${admin.id}`, {
        roles: [
          { roleId: org.roles.ADMIN.id, siteId: null },
          { roleId: org.roles.SUPER_ADMIN.id, siteId: null },
        ],
      })
      .expect(403);
    expect(errorOf(escalateSelf).code).toBe('FORBIDDEN');

    await client
      .patch(`/api/v1/users/${colleague.id}`, { roles: [{ roleId: org.roles.SUPER_ADMIN.id, siteId: null }] })
      .expect(403);
    await client
      .post('/api/v1/users', {
        email: 'root2@users.test',
        fullName: 'Root Two',
        password: 'Initial-Password-1',
        roles: [{ roleId: org.roles.SUPER_ADMIN.id, siteId: null }],
      })
      .expect(403);

    // Taking over the super admin through its password, MFA, status or sessions is refused too.
    await client
      .post(`/api/v1/users/${superAdmin.id}/reset-password`, { newPassword: 'Hijacked-Pass-1' })
      .expect(403);
    await client.post(`/api/v1/users/${superAdmin.id}/reset-mfa`).expect(403);
    await client.post(`/api/v1/users/${superAdmin.id}/revoke-sessions`).expect(403);
    await client.patch(`/api/v1/users/${superAdmin.id}`, { status: 'DISABLED' }).expect(403);
    await client.patch(`/api/v1/users/${superAdmin.id}`, { roles: [] }).expect(403);

    expect(await prisma.userRole.count({ where: { roleId: org.roles.SUPER_ADMIN.id } })).toBe(1);
    const root = await prisma.user.findUniqueOrThrow({ where: { id: superAdmin.id } });
    expect(await verifyPassword(root.passwordHash, TEST_PASSWORD)).toBe(true);

    // Roles within the ADMIN's own reach are fine.
    await client
      .patch(`/api/v1/users/${colleague.id}`, { roles: [{ roleId: org.roles.MANAGER.id, siteId: null }] })
      .expect(200);
  });
});

describe('POST /users/:userId/reset-password | reset-mfa | revoke-sessions', () => {
  it('reset-password sets a temporary password, forces a change, unlocks and revokes sessions', async () => {
    const { org, superAdmin, client } = await setup();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    await prisma.user.update({
      where: { id: user.id },
      data: { failedLoginCount: 3, lockedUntil: new Date(Date.now() + 600_000) },
    });
    const session = await loginAs(user);

    await client
      .post(`/api/v1/users/${user.id}/reset-password`, { newPassword: 'Temporary-Pass-1' })
      .expect(204);

    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row).toMatchObject({ mustChangePassword: true, failedLoginCount: 0, lockedUntil: null });
    expect(errorOf(await session.get('/api/v1/auth/me').expect(401)).code).toBe('SESSION_REVOKED');
    expect((await new ApiClient().login(user.email, TEST_PASSWORD)).status).toBe(401);
    const fresh = new ApiClient();
    expect((await fresh.login(user.email, 'Temporary-Pass-1')).status).toBe(200);
    expect(errorOf(await fresh.get('/api/v1/sites').expect(403)).code).toBe('PASSWORD_CHANGE_REQUIRED');

    const [audit] = await auditRows(org.organization.id, 'user.password_reset');
    expect(audit).toMatchObject({ actorUserId: superAdmin.id, entityId: user.id });
    expect(JSON.stringify(audit)).not.toContain('Temporary-Pass-1');

    expect(
      errorOf(
        await client.post(`/api/v1/users/${user.id}/reset-password`, { newPassword: 'short' }).expect(400),
      ).code,
    ).toBe('VALIDATION_ERROR');
    // Own password goes through change-password (which demands the current one).
    await client
      .post(`/api/v1/users/${superAdmin.id}/reset-password`, { newPassword: 'Temporary-Pass-1' })
      .expect(409);
  });

  it('reset-mfa removes the enrolment', async () => {
    const { org, superAdmin, client } = await setup();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    await prisma.user.update({
      where: { id: user.id },
      data: { mfaEnabled: true, mfaSecretEncrypted: 'v1:whatever' },
    });

    await client.post(`/api/v1/users/${user.id}/reset-mfa`).expect(204);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row).toMatchObject({ mfaEnabled: false, mfaSecretEncrypted: null });
    const [audit] = await auditRows(org.organization.id, 'user.mfa_reset');
    expect(audit?.metadata).toEqual({ wasEnabled: true });

    await client.post(`/api/v1/users/${superAdmin.id}/reset-mfa`).expect(409);
  });

  it('revoke-sessions signs the user out everywhere', async () => {
    const { org, client } = await setup();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const a = await loginAs(user);
    const b = await loginAs(user);

    await client.post(`/api/v1/users/${user.id}/revoke-sessions`).expect(204);
    expect(errorOf(await a.get('/api/v1/auth/me').expect(401)).code).toBe('SESSION_REVOKED');
    expect(errorOf(await b.get('/api/v1/auth/me').expect(401)).code).toBe('SESSION_REVOKED');
    const [audit] = await auditRows(org.organization.id, 'user.sessions_revoked');
    expect(audit?.metadata).toEqual({ revokedSessions: 2 });
    // The user is not disabled — a new login works.
    expect((await new ApiClient().login(user.email)).status).toBe(200);
  });

  it('answers 404 for unknown users and 400 for malformed ids', async () => {
    const { client } = await setup();
    const missing = '6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11';
    expect(errorOf(await client.get(`/api/v1/users/${missing}`).expect(404)).code).toBe('NOT_FOUND');
    expect(errorOf(await client.post(`/api/v1/users/${missing}/reset-mfa`).expect(404)).code).toBe(
      'NOT_FOUND',
    );
    expect(errorOf(await client.get('/api/v1/users/not-a-uuid').expect(400)).details[0]).toMatchObject({
      path: 'userId',
    });
  });
});
