import { describe, expect, it } from 'vitest';
import { audit } from '../../src/common/audit/audit';
import { loginAs, type ErrorBody } from '../helpers/api';
import { prisma } from '../helpers/db';
import {
  createEmployee,
  createOrganization,
  createRole,
  createSite,
  createUserWithRole,
} from '../helpers/factories';

/**
 * Tenant isolation: the organization always comes from the session, and anything that belongs
 * to another organization answers 404 NOT_FOUND — never 403, which would confirm it exists.
 */
async function twoTenants() {
  const a = await createOrganization({ name: 'Tenant A' });
  const b = await createOrganization({ name: 'Tenant B' });
  const aAdmin = await createUserWithRole(a, 'SUPER_ADMIN', { fullName: 'A Admin' });
  const aSite = await createSite(a.organization.id, { name: 'A Site' });

  const bSite = await createSite(b.organization.id, { name: 'B Site' });
  const bUser = await createUserWithRole(b, 'EMPLOYEE', {
    fullName: 'B User',
    email: 'b.user@tenant-b.test',
  });
  const bRole = await createRole(b.organization.id, { name: 'B Custom', permissions: ['attendance:self'] });
  const bEmployee = await createEmployee(b.organization.id);
  await audit.record(
    { organizationId: b.organization.id, actorUserId: bUser.id },
    { action: 'site.created', entityType: 'site', entityId: bSite.id },
  );
  return { a, b, aAdmin, aSite, bSite, bUser, bRole, bEmployee };
}

const expectNotFound = (response: { status: number; body: unknown }) => {
  expect(response.status, JSON.stringify(response.body)).toBe(404);
  expect((response.body as ErrorBody).error.code).toBe('NOT_FOUND');
};

describe('cross-tenant access', () => {
  it('returns 404 for every resource of another organization (read and write)', async () => {
    const { aAdmin, bSite, bUser, bRole } = await twoTenants();
    const client = await loginAs(aAdmin);

    expectNotFound(await client.get(`/api/v1/sites/${bSite.id}`));
    expectNotFound(await client.patch(`/api/v1/sites/${bSite.id}`, { name: 'Hijacked' }));

    expectNotFound(await client.get(`/api/v1/users/${bUser.id}`));
    expectNotFound(await client.patch(`/api/v1/users/${bUser.id}`, { status: 'DISABLED' }));
    expectNotFound(
      await client.post(`/api/v1/users/${bUser.id}/reset-password`, { newPassword: 'Hijacked-Pass-1' }),
    );
    expectNotFound(await client.post(`/api/v1/users/${bUser.id}/reset-mfa`));
    expectNotFound(await client.post(`/api/v1/users/${bUser.id}/revoke-sessions`));

    expectNotFound(await client.get(`/api/v1/roles/${bRole.id}`));
    expectNotFound(await client.patch(`/api/v1/roles/${bRole.id}`, { name: 'Hijacked' }));
    expectNotFound(await client.delete(`/api/v1/roles/${bRole.id}`));

    // Nothing in tenant B changed.
    expect((await prisma.site.findUniqueOrThrow({ where: { id: bSite.id } })).name).toBe('B Site');
    const user = await prisma.user.findUniqueOrThrow({ where: { id: bUser.id } });
    expect(user.status).toBe('ACTIVE');
    expect(user.mustChangePassword).toBe(false);
    expect(await prisma.role.count({ where: { id: bRole.id } })).toBe(1);
  });

  it('never lists records of another organization', async () => {
    const { a, b, aAdmin, aSite, bSite, bUser, bRole } = await twoTenants();
    const client = await loginAs(aAdmin);
    const ids = async (path: string) =>
      ((await client.get(path).expect(200)).body as { data: Array<{ id: string }> }).data.map(
        (row) => row.id,
      );

    const sites = await ids('/api/v1/sites');
    expect(sites).toEqual([aSite.id]);
    expect(sites).not.toContain(bSite.id);

    const users = await ids('/api/v1/users?pageSize=100');
    expect(users).toEqual([aAdmin.id]);
    expect(users).not.toContain(bUser.id);
    expect(await ids('/api/v1/users?q=tenant-b')).toEqual([]);
    expect(await ids(`/api/v1/users?roleId=${b.roles.EMPLOYEE.id}`)).toEqual([]);

    const roles = await ids('/api/v1/roles?pageSize=100');
    expect(roles).toHaveLength(6);
    expect(roles).not.toContain(bRole.id);
    expect(roles.sort()).toEqual(
      Object.values(a.roles)
        .map((role) => role.id)
        .sort(),
    );

    const audits = (await client.get('/api/v1/audit-logs').expect(200)).body as {
      data: Array<{ entityId: string | null }>;
      meta: { total: number };
    };
    expect(audits.data.some((row) => row.entityId === bSite.id)).toBe(false);
    expect((await client.get(`/api/v1/audit-logs?entityId=${bSite.id}`).expect(200)).body).toMatchObject({
      data: [],
      meta: { total: 0 },
    });

    const organization = (await client.get('/api/v1/organization').expect(200)).body as {
      data: { id: string };
    };
    expect(organization.data.id).toBe(a.organization.id);
  });

  it('refuses references to another organization inside request bodies', async () => {
    const { a, aAdmin, aSite, bSite, bRole, bEmployee } = await twoTenants();
    const client = await loginAs(aAdmin);
    const base = { email: 'new@tenant-a.test', fullName: 'New', password: 'Initial-Password-1' };

    const foreignRole = await client.post('/api/v1/users', {
      ...base,
      roles: [{ roleId: bRole.id, siteId: null }],
    });
    expect(foreignRole.status).toBe(422);
    expect((foreignRole.body as ErrorBody).error.details).toEqual([
      { path: 'roles.0.roleId', message: 'Role not found' },
    ]);

    const foreignSite = await client.post('/api/v1/users', {
      ...base,
      roles: [{ roleId: a.roles.EMPLOYEE.id, siteId: bSite.id }],
    });
    expect(foreignSite.status).toBe(422);
    expect((foreignSite.body as ErrorBody).error.details).toEqual([
      { path: 'roles.0.siteId', message: 'Site not found' },
    ]);

    const foreignEmployee = await client.post('/api/v1/users', {
      ...base,
      roles: [{ roleId: a.roles.EMPLOYEE.id, siteId: aSite.id }],
      employeeId: bEmployee.id,
    });
    expect(foreignEmployee.status).toBe(422);
    expect((foreignEmployee.body as ErrorBody).error.details[0]).toMatchObject({ path: 'employeeId' });

    expect(await prisma.user.count({ where: { email: base.email } })).toBe(0);
    expect((await prisma.employee.findUniqueOrThrow({ where: { id: bEmployee.id } })).userId).toBeNull();
  });

  it('keeps unique names independent per organization', async () => {
    const { aAdmin } = await twoTenants();
    const client = await loginAs(aAdmin);
    // "B Site" and "B Custom" exist in tenant B; tenant A can use the same names.
    await client.post('/api/v1/sites', { name: 'B Site' }).expect(201);
    await client
      .post('/api/v1/roles', { name: 'B Custom', dataScope: 'SELF', permissions: ['attendance:self'] })
      .expect(201);
  });
});
