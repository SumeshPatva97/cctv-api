import type { ZodTypeAny } from 'zod';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import * as attendanceSchemas from '../../src/modules/attendance/attendance.schema';
import * as authSchemas from '../../src/modules/auth/auth.schema';
import * as cameraSchemas from '../../src/modules/cameras/cameras.schema';
import * as departmentSchemas from '../../src/modules/departments/departments.schema';
import * as employeeSchemas from '../../src/modules/employees/employees.schema';
import * as organizationSchemas from '../../src/modules/organization/organization.schema';
import * as reportSchemas from '../../src/modules/reports/reports.schema';
import * as roleSchemas from '../../src/modules/roles/roles.schema';
import * as shiftSchemas from '../../src/modules/shifts/shifts.schema';
import * as siteSchemas from '../../src/modules/sites/sites.schema';
import * as userSchemas from '../../src/modules/users/users.schema';
import { loginAs, type ErrorBody } from '../helpers/api';
import { prisma, truncateAllTables } from '../helpers/db';
import {
  createDepartment,
  createEmployee,
  createOrganization,
  createRole,
  createSite,
  createUser,
  createUserWithRole,
} from '../helpers/factories';

/**
 * Security review — authorization kernel: privilege ceiling of `users:manage` / `roles:manage`,
 * mass assignment and MFA enforcement (fork A; ids match docs/ops/SECURITY-REVIEW.md).
 * Fixed findings are ordinary tests in the "fixed findings (regression)" blocks.
 */

const errorCode = (response: { body: unknown }) => (response.body as Partial<ErrorBody>).error?.code;

beforeEach(async () => {
  await truncateAllTables();
  await resetRateLimiters();
});

describe('controls: mass assignment', () => {
  const modulesUnderTest: Record<string, Record<string, unknown>> = {
    attendance: attendanceSchemas,
    auth: authSchemas,
    cameras: cameraSchemas,
    departments: departmentSchemas,
    employees: employeeSchemas,
    organization: organizationSchemas,
    reports: reportSchemas,
    roles: roleSchemas,
    shifts: shiftSchemas,
    sites: siteSchemas,
    users: userSchemas,
  };
  /** Not a request contract: placeholder for endpoints whose body is ignored (refresh, logout). */
  const NOT_STRICT_ON_PURPOSE = new Set(['auth.emptyBodySchema']);

  // Zod 4 internals (`schema._zod.def`). An object is strict when its catchall is `never`;
  // refinements are checks on the schema itself, transforms and preprocessors are pipes.
  type Def = {
    type: string;
    shape?: Record<string, ZodTypeAny>;
    catchall?: ZodTypeAny;
    innerType?: ZodTypeAny;
    element?: ZodTypeAny;
    valueType?: ZodTypeAny;
    options?: ZodTypeAny[];
    left?: ZodTypeAny;
    right?: ZodTypeAny;
    in?: ZodTypeAny;
    out?: ZodTypeAny;
  };
  const defOf = (schema: ZodTypeAny): Def => schema._zod.def as unknown as Def;

  /** Paths of every object (at any depth) inside `schema` that would silently accept unknown keys. */
  function lenientObjects(schema: ZodTypeAny, path: string, found: string[] = []): string[] {
    const def = defOf(schema);
    switch (def.type) {
      case 'object': {
        if (!def.catchall || defOf(def.catchall).type !== 'never') found.push(path);
        for (const [field, child] of Object.entries(def.shape ?? {})) {
          lenientObjects(child, `${path}.${field}`, found);
        }
        break;
      }
      case 'optional':
      case 'nullable':
      case 'default':
      case 'prefault':
      case 'nonoptional':
      case 'catch':
      case 'readonly':
        if (def.innerType) lenientObjects(def.innerType, path, found);
        break;
      case 'array':
        if (def.element) lenientObjects(def.element, `${path}[]`, found);
        break;
      case 'record':
        if (def.valueType) lenientObjects(def.valueType, `${path}{}`, found);
        break;
      case 'union':
        // includes discriminated unions
        (def.options ?? []).forEach((option, index) => lenientObjects(option, `${path}|${index}`, found));
        break;
      case 'intersection':
        if (def.left) lenientObjects(def.left, path, found);
        if (def.right) lenientObjects(def.right, path, found);
        break;
      case 'pipe':
        // `.transform()`: in = the schema · `z.preprocess()`: out = the schema
        if (def.in) lenientObjects(def.in, path, found);
        if (def.out) lenientObjects(def.out, path, found);
        break;
      default:
        break; // scalars, transform functions
    }
    return found;
  }

  it('every exported request-body schema is strict at every depth (unknown keys → 400)', () => {
    // Self-check of the walker: it must flag a passthrough object and a nested non-strict one.
    expect(lenientObjects(authSchemas.emptyBodySchema, 'x')).toEqual(['x']);
    expect(lenientObjects(authSchemas.meSchema, 'me')).toContain('me.organization');

    const lenient: string[] = [];
    let checked = 0;
    for (const [moduleName, exports] of Object.entries(modulesUnderTest)) {
      for (const [name, value] of Object.entries(exports)) {
        if (!/BodySchema$/.test(name) || NOT_STRICT_ON_PURPOSE.has(`${moduleName}.${name}`)) continue;
        checked += 1;
        lenient.push(...lenientObjects(value as ZodTypeAny, `${moduleName}.${name}`));
      }
    }
    expect(checked).toBeGreaterThan(25);
    expect(lenient).toEqual([]);
  });

  it('server-controlled fields cannot be injected through users, roles or organization bodies', async () => {
    const org = await createOrganization();
    const other = await createOrganization();
    const root = await createUserWithRole(org, 'SUPER_ADMIN');
    const target = await createUserWithRole(org, 'EMPLOYEE');
    const custom = await createRole(org.organization.id, { permissions: ['attendance:self'] });
    const client = await loginAs(root);

    const attempts = [
      client.patch(`/api/v1/users/${target.id}`, { fullName: 'X', organizationId: other.organization.id }),
      client.patch(`/api/v1/users/${target.id}`, { fullName: 'X', mustChangePassword: false }),
      client.patch(`/api/v1/users/${target.id}`, { fullName: 'X', mfaEnabled: false }),
      client.patch(`/api/v1/users/${target.id}`, { fullName: 'X', passwordHash: 'x' }),
      client.patch(`/api/v1/users/${target.id}`, { fullName: 'X', email: 'new@test.local' }),
      client.patch(`/api/v1/roles/${custom.id}`, { name: 'Y', isSystem: true }),
      client.patch(`/api/v1/roles/${custom.id}`, { name: 'Y', key: 'SUPER_ADMIN' }),
      client.patch(`/api/v1/roles/${custom.id}`, { name: 'Y', organizationId: other.organization.id }),
      client.patch('/api/v1/organization', { name: 'Z', status: 'SUSPENDED' }),
      client.patch('/api/v1/organization', { settings: { enforceMfaForPrivilegedRoles: true, extra: 1 } }),
    ];
    for (const attempt of attempts) {
      const response = await attempt;
      expect(response.status).toBe(400);
      expect(errorCode(response)).toBe('VALIDATION_ERROR');
    }
    const after = await prisma.user.findUniqueOrThrow({ where: { id: target.id } });
    expect(after).toMatchObject({ organizationId: org.organization.id, fullName: target.fullName });
  });
});

describe('controls: privilege ceiling', () => {
  it('a users:manage holder cannot grant, revoke or take over anything above their own permissions', async () => {
    const org = await createOrganization();
    const site = await createSite(org.organization.id);
    const userAdminRole = await createRole(org.organization.id, {
      permissions: ['users:read', 'users:manage'],
    });
    const cameraRole = await createRole(org.organization.id, { permissions: ['cameras:manage'] });
    const userAdmin = await createUser(org.organization.id, { grants: [{ roleId: userAdminRole.id }] });
    // The target holds SUPER_ADMIN for one site only — still above the caller's ceiling.
    const siteRoot = await createUser(org.organization.id, {
      grants: [{ roleId: org.roles.SUPER_ADMIN.id, siteId: site.id }],
    });
    const colleague = await createUserWithRole(org, 'EMPLOYEE');
    const client = await loginAs(userAdmin);

    // Granting a role with a permission the caller lacks — to others or to themselves.
    for (const roleId of [cameraRole.id, org.roles.EMPLOYEE.id, org.roles.ADMIN.id]) {
      await client.patch(`/api/v1/users/${colleague.id}`, { roles: [{ roleId, siteId: null }] }).expect(403);
      await client
        .patch(`/api/v1/users/${userAdmin.id}`, {
          roles: [
            { roleId: userAdminRole.id, siteId: null },
            { roleId, siteId: site.id },
          ],
        })
        .expect(403);
    }
    // Managing a more privileged account in any way.
    await client.patch(`/api/v1/users/${siteRoot.id}`, { status: 'DISABLED' }).expect(403);
    await client.patch(`/api/v1/users/${siteRoot.id}`, { fullName: 'Renamed' }).expect(403);
    await client
      .post(`/api/v1/users/${siteRoot.id}/reset-password`, { newPassword: 'Hijacked-Pass-1' })
      .expect(403);
    await client.post(`/api/v1/users/${siteRoot.id}/reset-mfa`).expect(403);
    await client.post(`/api/v1/users/${siteRoot.id}/revoke-sessions`).expect(403);
    // Removing a role above the ceiling from someone (EMPLOYEE role holds attendance:self).
    await client.patch(`/api/v1/users/${colleague.id}`, { roles: [] }).expect(403);

    expect(await prisma.userRole.count({ where: { userId: colleague.id } })).toBe(1);
    expect(await prisma.userRole.count({ where: { userId: userAdmin.id } })).toBe(1);
  });

  it('a site-limited users:manage / roles:manage grant opens none of the admin routes', async () => {
    const org = await createOrganization();
    const site = await createSite(org.organization.id);
    const limited = await createUser(org.organization.id, {
      grants: [{ roleId: org.roles.SUPER_ADMIN.id, siteId: site.id }],
    });
    const client = await loginAs(limited);
    await client.get('/api/v1/users').expect(403);
    await client.get('/api/v1/roles').expect(403);
    await client.get('/api/v1/audit-logs').expect(403);
    await client.get('/api/v1/organization').expect(403);
    await client.patch('/api/v1/organization', { name: 'Mine now' }).expect(403);
    await client
      .post('/api/v1/roles', { name: 'Backdoor', dataScope: 'ORGANIZATION', permissions: ['users:manage'] })
      .expect(403);
  });

  it('a role change is effective on the very next request and ends the sessions of the user', async () => {
    const org = await createOrganization();
    const root = await createUserWithRole(org, 'SUPER_ADMIN');
    const admin = await createUserWithRole(org, 'ADMIN');
    const rootClient = await loginAs(root);
    const adminClient = await loginAs(admin);
    await adminClient.get('/api/v1/users').expect(200);

    await rootClient
      .patch(`/api/v1/users/${admin.id}`, { roles: [{ roleId: org.roles.EMPLOYEE.id, siteId: null }] })
      .expect(200);
    expect(errorCode(await adminClient.get('/api/v1/users').expect(401))).toBe('SESSION_REVOKED');
    // Signing in again yields only the new, lower permissions.
    await (await loginAs(admin)).get('/api/v1/users').expect(403);
  });
});

describe('fixed findings (regression): authorization kernel', () => {
  it('A-05 users:manage cannot be used to widen the own data scope (TEAM → ORGANIZATION)', async () => {
    const org = await createOrganization();
    const teamAdminRole = await createRole(org.organization.id, {
      dataScope: 'TEAM',
      permissions: ['users:read', 'users:manage', 'attendance:read'],
    });
    const orgReaderRole = await createRole(org.organization.id, {
      dataScope: 'ORGANIZATION',
      permissions: ['attendance:read'],
    });
    const teamAdmin = await createUser(org.organization.id, { grants: [{ roleId: teamAdminRole.id }] });
    const client = await loginAs(teamAdmin);

    // Before the fix the ceiling compared permission KEYS only: "attendance:read" is held (TEAM
    // scope), so the caller could grant themselves the same key with ORGANIZATION scope.
    const response = await client.patch(`/api/v1/users/${teamAdmin.id}`, {
      roles: [
        { roleId: teamAdminRole.id, siteId: null },
        { roleId: orgReaderRole.id, siteId: null },
      ],
    });
    expect(response.status).toBe(403);
  });

  it('A-06 roles:manage cannot change scope or flags of a role that exceeds the own permissions', async () => {
    const org = await createOrganization();
    const roleEditorRole = await createRole(org.organization.id, {
      permissions: ['roles:read', 'roles:manage'],
    });
    const bigRole = await createRole(org.organization.id, {
      dataScope: 'TEAM',
      isPrivileged: true,
      permissions: ['users:manage', 'attendance:read', 'attendance:manage'],
    });
    const client = await loginAs(
      await createUser(org.organization.id, { grants: [{ roleId: roleEditorRole.id }] }),
    );

    // With `permissions` in the body this was always refused (403); before the fix the ceiling
    // was skipped without it.
    const widen = await client.patch(`/api/v1/roles/${bigRole.id}`, { dataScope: 'ORGANIZATION' });
    const unflag = await client.patch(`/api/v1/roles/${bigRole.id}`, { isPrivileged: false });
    expect([widen.status, unflag.status]).toEqual([403, 403]);
  });

  it('A-07 MFA enforcement follows the permissions of a role, not an author-chosen flag', async () => {
    const org = await createOrganization({ settings: { enforceMfaForPrivilegedRoles: true } });
    // Exactly what POST /roles stores when `isPrivileged` is omitted: false.
    const shadowAdminRole = await createRole(org.organization.id, {
      isPrivileged: false,
      permissions: ['users:read', 'users:manage', 'cameras:manage', 'cameras:view_live', 'audit:read'],
    });
    const shadowAdmin = await createUser(org.organization.id, { grants: [{ roleId: shadowAdminRole.id }] });
    const response = await (await loginAs(shadowAdmin)).get('/api/v1/users');
    expect(errorCode(response)).toBe('MFA_ENROLLMENT_REQUIRED');
  });

  it('A-08 users:manage alone cannot attach the own login to somebody else’s employee record', async () => {
    const org = await createOrganization();
    const userAdminRole = await createRole(org.organization.id, {
      permissions: ['users:read', 'users:manage', 'attendance:self'],
    });
    const userAdmin = await createUser(org.organization.id, { grants: [{ roleId: userAdminRole.id }] });
    const someone = await createEmployee(org.organization.id); // an employee without a login yet
    const client = await loginAs(userAdmin);

    // No employees:* permission was needed; afterwards attendance:self would act as that employee
    // (check-in/out, history, correction requests in their name).
    const response = await client.patch(`/api/v1/users/${userAdmin.id}`, { employeeId: someone.id });
    const linked = await prisma.employee.findUniqueOrThrow({ where: { id: someone.id } });
    expect({ status: response.status, linkedTo: linked.userId }).toEqual({ status: 403, linkedTo: null });
  });
});

describe('fixed findings (regression): department manager appointment', () => {
  it('D-04 departments:manage cannot be used to appoint oneself department manager and widen the own TEAM scope', async () => {
    const org = await createOrganization();
    // A team lead who may also maintain the department list: data permissions at TEAM scope.
    const teamLeadRole = await createRole(org.organization.id, {
      dataScope: 'TEAM',
      permissions: ['employees:read', 'attendance:read', 'departments:read', 'departments:manage'],
    });
    const teamLead = await createUser(org.organization.id, { grants: [{ roleId: teamLeadRole.id }] });
    const ownRecord = await createEmployee(org.organization.id, { userId: teamLead.id });
    const department = await createDepartment(org.organization.id);
    const stranger = await createEmployee(org.organization.id, { departmentId: department.id });
    const client = await loginAs(teamLead);
    const strangerPath = `/api/v1/employees/${stranger.id}`;

    await client.get(strangerPath).expect(404); // not a report, not in a department the caller manages

    // TEAM scope includes "members of departments the caller manages", and departments:manage
    // decides who manages a department — including the caller's own employee record.
    const appoint = await client.patch(`/api/v1/departments/${department.id}`, {
      managerEmployeeId: ownRecord.id,
    });
    const afterwards = await client.get(strangerPath);

    // Secure behaviour: the self-appointment is refused, or it does not widen the caller's scope.
    expect({ appoint: appoint.status, strangerVisible: afterwards.status === 200 }).not.toEqual({
      appoint: 200,
      strangerVisible: true,
    });
    expect(appoint.status).toBe(403);
    expect(afterwards.status).toBe(404);
  });

  it('D-04 an administrator who already sees every employee may head a department', async () => {
    const org = await createOrganization();
    const adminRole = await createRole(org.organization.id, {
      dataScope: 'ORGANIZATION',
      permissions: ['employees:read', 'attendance:read', 'departments:read', 'departments:manage'],
    });
    const admin = await createUser(org.organization.id, { grants: [{ roleId: adminRole.id }] });
    const ownRecord = await createEmployee(org.organization.id, { userId: admin.id });
    const department = await createDepartment(org.organization.id);
    const client = await loginAs(admin);

    const appoint = await client.patch(`/api/v1/departments/${department.id}`, {
      managerEmployeeId: ownRecord.id,
    });
    expect(appoint.status).toBe(200);
  });
});
