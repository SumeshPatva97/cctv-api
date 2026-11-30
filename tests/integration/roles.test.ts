import { describe, expect, it } from 'vitest';
import { PERMISSION_CATALOG, SYSTEM_ROLES } from '../../src/common/auth/permissions';
import { roleSchema } from '../../src/modules/roles/roles.schema';
import { loginAs, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import {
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
  const superAdmin = await createUserWithRole(org, 'SUPER_ADMIN');
  return { org, superAdmin, client: await loginAs(superAdmin) };
}

describe('GET /roles and GET /permissions', () => {
  it('lists the six system roles exactly as the contract defines them', async () => {
    const { client } = await setup();
    const response = await client.get('/api/v1/roles?sort=name:asc').expect(200);
    const roles = dataOf<unknown[]>(response).map((row) => roleSchema.parse(row));
    expect((response.body as { meta: unknown }).meta).toEqual({
      page: 1,
      pageSize: 20,
      total: 6,
      totalPages: 1,
    });

    for (const definition of SYSTEM_ROLES) {
      const role = roles.find((candidate) => candidate.key === definition.key);
      expect(role, definition.key).toMatchObject({
        name: definition.name,
        dataScope: definition.dataScope,
        isSystem: true,
        isPrivileged: definition.isPrivileged,
      });
      expect([...role!.permissions].sort()).toEqual([...definition.permissions].sort());
    }
    expect(roles.find((role) => role.key === 'SUPER_ADMIN')!.userCount).toBe(1);
    expect(roles.find((role) => role.key === 'EMPLOYEE')!.userCount).toBe(0);
  });

  it('counts distinct users, not grants', async () => {
    const { org, client } = await setup();
    const siteA = await createSite(org.organization.id);
    const siteB = await createSite(org.organization.id);
    await createUser(org.organization.id, {
      grants: [
        { roleId: org.roles.SECURITY_OPERATOR.id, siteId: siteA.id },
        { roleId: org.roles.SECURITY_OPERATOR.id, siteId: siteB.id },
      ],
    });
    const role = dataOf<{ userCount: number }>(
      await client.get(`/api/v1/roles/${org.roles.SECURITY_OPERATOR.id}`).expect(200),
    );
    expect(role.userCount).toBe(1);
  });

  it('returns the unpaginated permission catalog', async () => {
    const { client } = await setup();
    const response = await client.get('/api/v1/permissions').expect(200);
    expect(response.body).toEqual({
      data: PERMISSION_CATALOG.map(({ key, description }) => ({ key, description })),
    });
    expect(dataOf<unknown[]>(response)).toHaveLength(25);
  });
});

describe('custom roles', () => {
  it('creates, updates and deletes a custom role with audit rows', async () => {
    const { org, superAdmin, client } = await setup();

    const created = await client
      .post('/api/v1/roles', {
        name: 'Shift Supervisor',
        description: 'Reviews attendance for a site',
        dataScope: 'ORGANIZATION',
        permissions: ['attendance:read', 'employees:read', 'attendance:read'],
      })
      .expect(201);
    const role = roleSchema.parse(dataOf(created));
    expect(role).toMatchObject({
      key: null,
      name: 'Shift Supervisor',
      dataScope: 'ORGANIZATION',
      isSystem: false,
      isPrivileged: false,
      permissions: ['employees:read', 'attendance:read'], // de-duplicated, catalog order
      userCount: 0,
    });

    const updated = await client
      .patch(`/api/v1/roles/${role.id}`, {
        dataScope: 'TEAM',
        isPrivileged: true,
        permissions: ['attendance:read', 'corrections:review'],
      })
      .expect(200);
    expect(dataOf(updated)).toMatchObject({
      name: 'Shift Supervisor',
      dataScope: 'TEAM',
      isPrivileged: true,
      permissions: ['attendance:read', 'corrections:review'],
    });
    const stored = await prisma.rolePermission.findMany({
      where: { roleId: role.id },
      include: { permission: true },
    });
    expect(stored.map((rp) => rp.permission.key).sort()).toEqual(['attendance:read', 'corrections:review']);

    await client.delete(`/api/v1/roles/${role.id}`).expect(204);
    expect(await prisma.role.count({ where: { id: role.id } })).toBe(0);
    expect(errorOf(await client.get(`/api/v1/roles/${role.id}`).expect(404)).code).toBe('NOT_FOUND');

    const actions = (await auditRows(org.organization.id)).filter((row) => row.entityType === 'role');
    expect(actions.map((row) => row.action)).toEqual(['role.created', 'role.updated', 'role.deleted']);
    expect(actions.every((row) => row.actorUserId === superAdmin.id && row.entityId === role.id)).toBe(true);
    expect(actions[1]?.metadata).toMatchObject({
      before: { dataScope: 'ORGANIZATION', permissions: ['employees:read', 'attendance:read'] },
      after: { dataScope: 'TEAM', permissions: ['attendance:read', 'corrections:review'] },
    });
  });

  it('validates input: unknown permission, bad scope, duplicate name', async () => {
    const { client } = await setup();
    const base = { name: 'Custom', dataScope: 'SELF', permissions: ['attendance:self'] };

    const unknownPermission = await client
      .post('/api/v1/roles', { ...base, permissions: ['root:everything'] })
      .expect(400);
    expect(errorOf(unknownPermission).details[0]).toMatchObject({ path: 'permissions.0' });
    expect(
      errorOf(await client.post('/api/v1/roles', { ...base, dataScope: 'GALAXY' }).expect(400)).code,
    ).toBe('VALIDATION_ERROR');
    expect(
      errorOf(await client.post('/api/v1/roles', { ...base, key: 'SUPER_ADMIN' }).expect(400)).code,
    ).toBe('VALIDATION_ERROR');
    expect(errorOf(await client.post('/api/v1/roles', { ...base, isSystem: true }).expect(400)).code).toBe(
      'VALIDATION_ERROR',
    );

    await client.post('/api/v1/roles', base).expect(201);
    const duplicate = await client.post('/api/v1/roles', base).expect(409);
    expect(errorOf(duplicate)).toMatchObject({
      code: 'CONFLICT',
      details: [{ path: 'name', message: 'Must be unique' }],
    });
    // System role names are taken as well.
    expect(errorOf(await client.post('/api/v1/roles', { ...base, name: 'Admin' }).expect(409)).code).toBe(
      'CONFLICT',
    );
  });

  it('system roles are immutable (409 on PATCH and DELETE)', async () => {
    const { org, client } = await setup();
    for (const role of Object.values(org.roles)) {
      const patch = await client.patch(`/api/v1/roles/${role.id}`, { permissions: [] }).expect(409);
      expect(errorOf(patch)).toMatchObject({ code: 'CONFLICT', message: 'System roles cannot be modified' });
      const remove = await client.delete(`/api/v1/roles/${role.id}`).expect(409);
      expect(errorOf(remove).message).toBe('System roles cannot be deleted');
    }
    expect(await prisma.role.count({ where: { organizationId: org.organization.id, isSystem: true } })).toBe(
      6,
    );
  });

  it('refuses to delete a role that is still assigned (409)', async () => {
    const { org, client } = await setup();
    const role = await createRole(org.organization.id, { permissions: ['attendance:self'] });
    const holder = await createUser(org.organization.id, { grants: [{ roleId: role.id }] });

    const blocked = await client.delete(`/api/v1/roles/${role.id}`).expect(409);
    expect(errorOf(blocked).code).toBe('CONFLICT');

    await client.patch(`/api/v1/users/${holder.id}`, { roles: [] }).expect(200);
    await client.delete(`/api/v1/roles/${role.id}`).expect(204);
  });

  it('a role author cannot put permissions into a role that they do not hold themselves', async () => {
    const { org } = await setup();
    const roleEditor = await createRole(org.organization.id, {
      permissions: ['roles:read', 'roles:manage', 'attendance:self'],
    });
    const client = await loginAs(
      await createUser(org.organization.id, { grants: [{ roleId: roleEditor.id }] }),
    );

    await client
      .post('/api/v1/roles', { name: 'Harmless', dataScope: 'SELF', permissions: ['attendance:self'] })
      .expect(201);
    const escalation = await client
      .post('/api/v1/roles', {
        name: 'Backdoor',
        dataScope: 'ORGANIZATION',
        permissions: ['users:manage', 'settings:manage'],
      })
      .expect(403);
    expect(errorOf(escalation).code).toBe('FORBIDDEN');
    await client
      .patch(`/api/v1/roles/${roleEditor.id}`, { permissions: ['roles:manage', 'users:manage'] })
      .expect(403);
    expect(await prisma.role.count({ where: { name: 'Backdoor' } })).toBe(0);
  });

  it('permission changes of a role are effective on the next request of its users', async () => {
    const { org, client } = await setup();
    const role = await createRole(org.organization.id, { permissions: ['sites:read'] });
    const holder = await loginAs(await createUser(org.organization.id, { grants: [{ roleId: role.id }] }));
    await holder.get('/api/v1/sites').expect(200);
    await holder.get('/api/v1/audit-logs').expect(403);

    await client.patch(`/api/v1/roles/${role.id}`, { permissions: ['audit:read'] }).expect(200);
    await holder.get('/api/v1/sites').expect(403);
    await holder.get('/api/v1/audit-logs').expect(200);
  });
});
