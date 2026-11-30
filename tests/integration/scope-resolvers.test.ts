import type { Employee } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import {
  assertEmployeeInScope,
  cameraScopeWhere,
  employeeScopeWhere,
  isCameraInScope,
  isEmployeeInScope,
} from '../../src/common/auth/scope';
import { ForbiddenError, NotFoundError } from '../../src/common/errors';
import { prisma } from '../helpers/db';
import {
  createCamera,
  createDepartment,
  createEmployee,
  createOrganization,
  createRole,
  createSite,
  createUser,
  createUserWithRole,
  principalFor,
} from '../helpers/factories';

/**
 * The data-scope rules of docs/API-CONTRACT.md §3, executed against real rows:
 * the filters returned by the resolvers are run through Prisma and compared with the
 * employees / cameras the caller is supposed to reach.
 */

async function world() {
  const org = await createOrganization({ name: 'Scope Org' });
  const orgId = org.organization.id;
  const headOffice = await createSite(orgId, { name: 'Head Office' });
  const warehouse = await createSite(orgId, { name: 'Warehouse' });

  // The manager, their team, and unrelated people.
  const managerUser = await createUserWithRole(org, 'MANAGER');
  const manager = await createEmployee(orgId, {
    userId: managerUser.id,
    siteId: headOffice.id,
    lastName: 'Manager',
  });
  const managedDepartment = await createDepartment(orgId, { managerEmployeeId: manager.id });
  const otherDepartment = await createDepartment(orgId);

  const directReportHq = await createEmployee(orgId, {
    managerId: manager.id,
    siteId: headOffice.id,
    lastName: 'ReportHQ',
  });
  const directReportWh = await createEmployee(orgId, {
    managerId: manager.id,
    siteId: warehouse.id,
    lastName: 'ReportWH',
  });
  const departmentMember = await createEmployee(orgId, {
    departmentId: managedDepartment.id,
    siteId: warehouse.id,
    lastName: 'DeptMember',
  });
  const strangerHq = await createEmployee(orgId, {
    departmentId: otherDepartment.id,
    siteId: headOffice.id,
    lastName: 'StrangerHQ',
  });
  const strangerWh = await createEmployee(orgId, { siteId: warehouse.id, lastName: 'StrangerWH' });
  const noSite = await createEmployee(orgId, { lastName: 'NoSite' });

  // A second tenant that must never show up anywhere.
  const foreign = await createOrganization({ name: 'Foreign Org' });
  const foreignSite = await createSite(foreign.organization.id);
  const foreignEmployee = await createEmployee(foreign.organization.id, { siteId: foreignSite.id });
  const foreignCamera = await createCamera(foreign.organization.id, foreignSite.id);

  const all = [manager, directReportHq, directReportWh, departmentMember, strangerHq, strangerWh, noSite];
  return {
    org,
    orgId,
    headOffice,
    warehouse,
    managerUser,
    manager,
    managedDepartment,
    directReportHq,
    directReportWh,
    departmentMember,
    strangerHq,
    strangerWh,
    noSite,
    foreign,
    foreignSite,
    foreignEmployee,
    foreignCamera,
    all,
  };
}

async function visibleEmployees(
  userId: string,
  permission: Parameters<typeof employeeScopeWhere>[1],
): Promise<string[] | null> {
  const where = employeeScopeWhere(await principalFor(userId), permission);
  if (where === null) return null;
  const rows = await prisma.employee.findMany({
    where,
    select: { lastName: true },
    orderBy: { lastName: 'asc' },
  });
  return rows.map((row) => row.lastName);
}

const names = (employees: Employee[]) => employees.map((employee) => employee.lastName).sort();

describe('employeeScopeWhere', () => {
  it('ORGANIZATION scope without a site → every employee of the organization, and only of it', async () => {
    const w = await world();
    const admin = await createUserWithRole(w.org, 'ADMIN');
    expect(await visibleEmployees(admin.id, 'employees:read')).toEqual(names(w.all));

    const where = employeeScopeWhere(await principalFor(admin.id), 'employees:read');
    expect(where).toEqual({ organizationId: w.orgId });
    expect(await prisma.employee.count({ where: { AND: [where!, { id: w.foreignEmployee.id }] } })).toBe(0);
  });

  it('ORGANIZATION scope limited to a site → only employees of that site', async () => {
    const w = await world();
    const siteAdmin = await createUser(w.orgId, {
      grants: [{ roleId: w.org.roles.ADMIN.id, siteId: w.warehouse.id }],
    });
    expect(await visibleEmployees(siteAdmin.id, 'employees:read')).toEqual(
      names([w.directReportWh, w.departmentMember, w.strangerWh]),
    );
  });

  it('TEAM scope → own record, direct reports and members of managed departments', async () => {
    const w = await world();
    expect(await visibleEmployees(w.managerUser.id, 'attendance:read')).toEqual(
      names([w.manager, w.directReportHq, w.directReportWh, w.departmentMember]),
    );
  });

  it('TEAM scope limited to a site → the team intersected with that site', async () => {
    const w = await world();
    const user = await createUser(w.orgId, {
      grants: [{ roleId: w.org.roles.MANAGER.id, siteId: w.warehouse.id }],
    });
    await prisma.employee.update({ where: { id: w.manager.id }, data: { userId: user.id } }); // same employee, other login
    expect(await visibleEmployees(user.id, 'attendance:read')).toEqual(
      names([w.directReportWh, w.departmentMember]),
    );
  });

  it('SELF scope → own record only', async () => {
    const w = await world();
    const user = await createUserWithRole(w.org, 'EMPLOYEE');
    const self = await createEmployee(w.orgId, {
      userId: user.id,
      managerId: w.manager.id,
      lastName: 'Self',
    });
    expect(await visibleEmployees(user.id, 'attendance:self')).toEqual(['Self']);
    expect(self.managerId).toBe(w.manager.id);
  });

  it('TEAM and SELF scopes without a linked employee record → no access (null)', async () => {
    const w = await world();
    const manager = await createUserWithRole(w.org, 'MANAGER');
    const employee = await createUserWithRole(w.org, 'EMPLOYEE');
    expect(await visibleEmployees(manager.id, 'attendance:read')).toBeNull();
    expect(await visibleEmployees(employee.id, 'attendance:self')).toBeNull();
  });

  it('returns null when no grant contains the permission', async () => {
    const w = await world();
    const employee = await createUserWithRole(w.org, 'EMPLOYEE');
    await createEmployee(w.orgId, { userId: employee.id });
    expect(await visibleEmployees(employee.id, 'attendance:read')).toBeNull();
    expect(await visibleEmployees(employee.id, 'employees:manage')).toBeNull();
    // MANAGER has reports:view but not attendance:manage.
    expect(await visibleEmployees(w.managerUser.id, 'attendance:manage')).toBeNull();
  });

  it('only grants whose role contains the permission count', async () => {
    const w = await world();
    // attendance:read through MANAGER (TEAM); employees:manage through a site-limited ADMIN grant.
    const user = await createUser(w.orgId, {
      grants: [{ roleId: w.org.roles.MANAGER.id }, { roleId: w.org.roles.ADMIN.id, siteId: w.headOffice.id }],
    });
    await prisma.employee.update({ where: { id: w.manager.id }, data: { userId: user.id } });

    // employees:manage exists only in the ADMIN grant → Head Office employees.
    expect(await visibleEmployees(user.id, 'employees:manage')).toEqual(
      names([w.manager, w.directReportHq, w.strangerHq]),
    );
    // attendance:read is in both grants → union of the team and the Head Office.
    expect(await visibleEmployees(user.id, 'attendance:read')).toEqual(
      names([w.manager, w.directReportHq, w.directReportWh, w.departmentMember, w.strangerHq]),
    );
  });

  it('unions site grants of the same role', async () => {
    const w = await world();
    const third = await createSite(w.orgId, { name: 'Third' });
    const thirdEmployee = await createEmployee(w.orgId, { siteId: third.id, lastName: 'ThirdSite' });
    const viewer = await createRole(w.orgId, { permissions: ['employees:read'], dataScope: 'ORGANIZATION' });
    const user = await createUser(w.orgId, {
      grants: [
        { roleId: viewer.id, siteId: w.headOffice.id },
        { roleId: viewer.id, siteId: third.id },
      ],
    });
    expect(await visibleEmployees(user.id, 'employees:read')).toEqual(
      names([w.manager, w.directReportHq, w.strangerHq, thirdEmployee]),
    );
  });

  it('an organization-wide grant wins over narrower grants', async () => {
    const w = await world();
    const user = await createUser(w.orgId, {
      grants: [{ roleId: w.org.roles.MANAGER.id }, { roleId: w.org.roles.AUDITOR.id }],
    });
    expect(await visibleEmployees(user.id, 'attendance:read')).toEqual(names(w.all));
  });

  it('never crosses tenants, even when ids of another organization are used', async () => {
    const w = await world();
    // A foreign employee "reports" to our manager and sits in the foreign organization.
    await prisma.employee.update({ where: { id: w.foreignEmployee.id }, data: { managerId: w.manager.id } });
    const principal = await principalFor(w.managerUser.id);
    expect(await isEmployeeInScope(prisma, principal, 'attendance:read', w.foreignEmployee.id)).toBe(false);

    const foreignAdmin = await createUserWithRole(w.foreign, 'SUPER_ADMIN');
    const foreignPrincipal = await principalFor(foreignAdmin.id);
    for (const employee of w.all) {
      expect(await isEmployeeInScope(prisma, foreignPrincipal, 'employees:read', employee.id)).toBe(false);
    }
    expect(await isEmployeeInScope(prisma, foreignPrincipal, 'employees:read', w.foreignEmployee.id)).toBe(
      true,
    );
  });
});

describe('assertEmployeeInScope', () => {
  it('returns the employee inside the scope', async () => {
    const w = await world();
    const principal = await principalFor(w.managerUser.id);
    const employee = await assertEmployeeInScope(prisma, principal, 'attendance:read', w.directReportWh.id);
    expect(employee.id).toBe(w.directReportWh.id);
  });

  it('throws NotFound outside the scope, for other tenants and for unknown ids', async () => {
    const w = await world();
    const principal = await principalFor(w.managerUser.id);
    for (const id of [w.strangerHq.id, w.foreignEmployee.id, '6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11']) {
      await expect(assertEmployeeInScope(prisma, principal, 'attendance:read', id)).rejects.toBeInstanceOf(
        NotFoundError,
      );
    }
  });

  it('throws Forbidden when the permission is not held at all', async () => {
    const w = await world();
    const principal = await principalFor(w.managerUser.id);
    await expect(
      assertEmployeeInScope(prisma, principal, 'attendance:manage', w.directReportHq.id),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('throws NotFound for TEAM scope without an employee record (permission held, nothing in scope)', async () => {
    const w = await world();
    const principal = await principalFor((await createUserWithRole(w.org, 'MANAGER')).id);
    await expect(
      assertEmployeeInScope(prisma, principal, 'attendance:read', w.directReportHq.id),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('cameraScopeWhere', () => {
  async function cameras() {
    const w = await world();
    const hqCam = await createCamera(w.orgId, w.headOffice.id, { name: 'HQ Lobby' });
    const whCam = await createCamera(w.orgId, w.warehouse.id, { name: 'WH Dock' });
    const whAssigned = await createCamera(w.orgId, w.warehouse.id, { name: 'WH Gate' });
    const deleted = await createCamera(w.orgId, w.headOffice.id, {
      name: 'HQ Removed',
      deletedAt: new Date(),
    });
    return { ...w, hqCam, whCam, whAssigned, deleted };
  }

  async function visibleCameras(
    userId: string,
    permission: Parameters<typeof cameraScopeWhere>[1],
  ): Promise<string[] | null> {
    const where = cameraScopeWhere(await principalFor(userId), permission);
    if (where === null) return null;
    const rows = await prisma.camera.findMany({ where, select: { name: true }, orderBy: { name: 'asc' } });
    return rows.map((row) => row.name);
  }

  it('organization-wide grant → every (non-deleted) camera of the organization', async () => {
    const c = await cameras();
    const admin = await createUserWithRole(c.org, 'ADMIN');
    expect(await visibleCameras(admin.id, 'cameras:read')).toEqual(['HQ Lobby', 'WH Dock', 'WH Gate']);
    expect(await visibleCameras(admin.id, 'cameras:manage')).toEqual(['HQ Lobby', 'WH Dock', 'WH Gate']);
  });

  it('site-restricted operator → cameras of the granted site only; other sites are invisible', async () => {
    const c = await cameras();
    const operator = await createUserWithRole(c.org, 'SECURITY_OPERATOR', { siteId: c.headOffice.id });
    expect(await visibleCameras(operator.id, 'cameras:read')).toEqual(['HQ Lobby']);
    expect(await visibleCameras(operator.id, 'cameras:view_live')).toEqual(['HQ Lobby']);

    const principal = await principalFor(operator.id);
    expect(await isCameraInScope(prisma, principal, 'cameras:view_live', c.hqCam.id)).toBe(true);
    expect(await isCameraInScope(prisma, principal, 'cameras:view_live', c.whCam.id)).toBe(false);
    expect(await isCameraInScope(prisma, principal, 'cameras:view_live', c.deleted.id)).toBe(false);
    expect(await isCameraInScope(prisma, principal, 'cameras:view_live', c.foreignCamera.id)).toBe(false);
  });

  it('an explicit camera assignment adds that camera for the permissions the user holds', async () => {
    const c = await cameras();
    const operator = await createUserWithRole(c.org, 'SECURITY_OPERATOR', { siteId: c.headOffice.id });
    await prisma.cameraAssignment.create({
      data: { organizationId: c.orgId, cameraId: c.whAssigned.id, userId: operator.id },
    });
    expect(await visibleCameras(operator.id, 'cameras:read')).toEqual(['HQ Lobby', 'WH Gate']);
    expect(await visibleCameras(operator.id, 'cameras:view_live')).toEqual(['HQ Lobby', 'WH Gate']);
    // The operator role has no cameras:manage → an assignment never creates that permission.
    expect(await visibleCameras(operator.id, 'cameras:manage')).toBeNull();
  });

  it('an assignment without the permission grants nothing', async () => {
    const c = await cameras();
    const employee = await createUserWithRole(c.org, 'EMPLOYEE');
    await prisma.cameraAssignment.create({
      data: { organizationId: c.orgId, cameraId: c.hqCam.id, userId: employee.id },
    });
    expect(await visibleCameras(employee.id, 'cameras:read')).toBeNull();
    expect(await isCameraInScope(prisma, await principalFor(employee.id), 'cameras:read', c.hqCam.id)).toBe(
      false,
    );
  });

  it('unions several site grants and never leaks another tenant', async () => {
    const c = await cameras();
    const operator = await createUser(c.orgId, {
      grants: [
        { roleId: c.org.roles.SECURITY_OPERATOR.id, siteId: c.headOffice.id },
        { roleId: c.org.roles.SECURITY_OPERATOR.id, siteId: c.warehouse.id },
      ],
    });
    expect(await visibleCameras(operator.id, 'cameras:read')).toEqual(['HQ Lobby', 'WH Dock', 'WH Gate']);

    const foreignAdmin = await createUserWithRole(c.foreign, 'SUPER_ADMIN');
    const foreignVisible = await prisma.camera.findMany({
      where: cameraScopeWhere(await principalFor(foreignAdmin.id), 'cameras:read')!,
    });
    expect(foreignVisible.map((camera) => camera.id)).toEqual([c.foreignCamera.id]);
  });
});
