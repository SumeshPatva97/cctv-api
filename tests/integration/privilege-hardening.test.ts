import { afterEach, describe, expect, it, vi } from 'vitest';
import { realtime, rooms, roomsForPrincipal } from '../../src/realtime';
import { loginAs, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import {
  createEmployee,
  createOrganization,
  createRole,
  createSite,
  createUser,
  createUserWithRole,
  principalFor,
} from '../helpers/factories';
import {
  at,
  createWorker,
  recordSession,
  setClock,
  useControlledClock,
} from '../helpers/factories.workforce';

/**
 * Regression tests for the authorization fixes that came out of the security review: the
 * privilege ceiling respects the data scope, a role that is out of reach cannot be edited at
 * all, MFA enforcement follows what a role can do, nobody re-points their own login, a
 * terminated manager has no team, and realtime hints stay inside the reviewer's scope.
 */
useControlledClock();

const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error;
const dataOf = <T>(response: { body: unknown }) => (response.body as { data: T }).data;
const USERS = '/api/v1/users';
const ROLES = '/api/v1/roles';
const EMPLOYEES = '/api/v1/employees';
const CORRECTIONS = '/api/v1/attendance/corrections';
const ADJUSTMENTS = '/api/v1/attendance/adjustments';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('privilege ceiling and data scope', () => {
  it('users:manage cannot hand out a permission at a wider data scope than the caller holds it', async () => {
    const org = await createOrganization();
    const orgId = org.organization.id;
    const teamAdminRole = await createRole(orgId, {
      dataScope: 'TEAM',
      permissions: ['users:read', 'users:manage', 'attendance:read', 'sites:read'],
    });
    const orgReader = await createRole(orgId, {
      dataScope: 'ORGANIZATION',
      permissions: ['attendance:read'],
    });
    const teamReader = await createRole(orgId, { dataScope: 'TEAM', permissions: ['attendance:read'] });
    const selfReader = await createRole(orgId, { dataScope: 'SELF', permissions: ['attendance:read'] });
    // The data scope is irrelevant for permissions that are not about employee records.
    const orgSites = await createRole(orgId, { dataScope: 'ORGANIZATION', permissions: ['sites:read'] });

    const teamAdmin = await createUser(orgId, { grants: [{ roleId: teamAdminRole.id }] });
    const colleague = await createUser(orgId);
    const client = await loginAs(teamAdmin);
    const grant = (userId: string, roleIds: string[]) =>
      client.patch(`${USERS}/${userId}`, { roles: roleIds.map((roleId) => ({ roleId, siteId: null })) });

    // To themselves …
    const own = await grant(teamAdmin.id, [teamAdminRole.id, orgReader.id]);
    expect(own.status).toBe(403);
    expect(errorOf(own).message).toContain('exceeds your own permissions');
    // … to somebody else, and when creating a user.
    expect((await grant(colleague.id, [orgReader.id])).status).toBe(403);
    const created = await client.post(USERS, {
      email: 'wide@test.local',
      fullName: 'Wide Reader',
      password: 'A-Long-Enough-Password-1',
      roles: [{ roleId: orgReader.id, siteId: null }],
    });
    expect(created.status).toBe(403);
    expect(await prisma.userRole.count({ where: { roleId: orgReader.id } })).toBe(0);

    // The same or a narrower scope, and scope-independent permissions, are within reach.
    await grant(colleague.id, [teamReader.id, selfReader.id, orgSites.id]).expect(200);
    expect(await prisma.userRole.count({ where: { userId: colleague.id } })).toBe(3);
  });

  it('a user holding a permission at a wider scope cannot be taken over by a narrower-scoped administrator', async () => {
    const org = await createOrganization();
    const orgId = org.organization.id;
    const teamAdminRole = await createRole(orgId, {
      dataScope: 'TEAM',
      permissions: ['users:read', 'users:manage', 'attendance:read'],
    });
    const orgReader = await createRole(orgId, {
      dataScope: 'ORGANIZATION',
      permissions: ['attendance:read'],
    });
    const client = await loginAs(await createUser(orgId, { grants: [{ roleId: teamAdminRole.id }] }));
    const target = await createUser(orgId, { grants: [{ roleId: orgReader.id }] });

    const reset = await client.post(`${USERS}/${target.id}/reset-password`, {
      newPassword: 'Another-Long-Password-1',
    });
    expect(reset.status).toBe(403);
    expect((await client.patch(`${USERS}/${target.id}`, { status: 'DISABLED' })).status).toBe(403);
    expect((await client.post(`${USERS}/${target.id}/revoke-sessions`)).status).toBe(403);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).status).toBe('ACTIVE');
  });

  it('roles:manage cannot create or widen a role beyond the own data scope', async () => {
    const org = await createOrganization();
    const orgId = org.organization.id;
    const teamRoleAdmin = await createRole(orgId, {
      dataScope: 'TEAM',
      permissions: ['roles:read', 'roles:manage', 'attendance:read', 'sites:read'],
    });
    const client = await loginAs(await createUser(orgId, { grants: [{ roleId: teamRoleAdmin.id }] }));

    const tooWide = await client.post(ROLES, {
      name: 'Org readers',
      dataScope: 'ORGANIZATION',
      permissions: ['attendance:read'],
    });
    expect(tooWide.status).toBe(403);
    expect(errorOf(tooWide).message).toContain('attendance:read (ORGANIZATION)');

    const team = await client
      .post(ROLES, { name: 'Team readers', dataScope: 'TEAM', permissions: ['attendance:read'] })
      .expect(201);
    const roleId = dataOf<{ id: string }>(team).id;
    expect((await client.patch(`${ROLES}/${roleId}`, { dataScope: 'ORGANIZATION' })).status).toBe(403);
    await client.patch(`${ROLES}/${roleId}`, { dataScope: 'SELF' }).expect(200);
    // Scope-independent permissions may sit in a role of any scope.
    await client
      .post(ROLES, { name: 'Site list', dataScope: 'ORGANIZATION', permissions: ['sites:read'] })
      .expect(201);
  });

  it('a role that exceeds the own permissions cannot be changed in any field, nor deleted', async () => {
    const org = await createOrganization();
    const orgId = org.organization.id;
    const editorRole = await createRole(orgId, { permissions: ['roles:read', 'roles:manage'] });
    const bigRole = await createRole(orgId, {
      name: 'Big role',
      dataScope: 'TEAM',
      isPrivileged: true,
      permissions: ['users:manage', 'attendance:read', 'attendance:manage'],
    });
    const client = await loginAs(await createUser(orgId, { grants: [{ roleId: editorRole.id }] }));

    for (const body of [
      { dataScope: 'ORGANIZATION' },
      { isPrivileged: false },
      { name: 'Harmless looking name' },
      { description: 'x' },
      { permissions: [] },
    ]) {
      const response = await client.patch(`${ROLES}/${bigRole.id}`, body);
      expect(response.status, JSON.stringify(body)).toBe(403);
      expect(errorOf(response).code).toBe('FORBIDDEN');
    }
    expect((await client.delete(`${ROLES}/${bigRole.id}`)).status).toBe(403);

    const unchanged = await prisma.role.findUniqueOrThrow({
      where: { id: bigRole.id },
      include: { rolePermissions: true },
    });
    expect(unchanged).toMatchObject({ name: 'Big role', dataScope: 'TEAM', isPrivileged: true });
    expect(unchanged.rolePermissions).toHaveLength(3);
    expect(await auditRows(orgId, 'role.updated')).toHaveLength(0);

    // A role within reach stays editable.
    const small = await createRole(orgId, { permissions: ['roles:read'] });
    await client.patch(`${ROLES}/${small.id}`, { name: 'Renamed', isPrivileged: true }).expect(200);
  });
});

describe('MFA enforcement follows what a role can do', () => {
  it('a role with any *:manage permission is privileged whatever its flag says', async () => {
    const org = await createOrganization({ settings: { enforceMfaForPrivilegedRoles: true } });
    const orgId = org.organization.id;
    const shadowAdminRole = await createRole(orgId, {
      isPrivileged: false,
      permissions: ['users:read', 'users:manage'],
    });
    const readerRole = await createRole(orgId, { isPrivileged: false, permissions: ['users:read'] });
    const flaggedRole = await createRole(orgId, { isPrivileged: true, permissions: ['users:read'] });

    const blocked = await (
      await loginAs(await createUser(orgId, { grants: [{ roleId: shadowAdminRole.id }] }))
    ).get(USERS);
    expect(blocked.status).toBe(403);
    expect(errorOf(blocked).code).toBe('MFA_ENROLLMENT_REQUIRED');

    const flagged = await (
      await loginAs(await createUser(orgId, { grants: [{ roleId: flaggedRole.id }] }))
    ).get(USERS);
    expect(errorOf(flagged).code).toBe('MFA_ENROLLMENT_REQUIRED');

    const reader = await loginAs(await createUser(orgId, { grants: [{ roleId: readerRole.id }] }));
    await reader.get(USERS).expect(200);
    const me = await reader.get('/api/v1/auth/me').expect(200);
    expect(dataOf<{ mfaEnrollmentRequired: boolean }>(me).mfaEnrollmentRequired).toBe(false);

    // The system roles without a *:manage permission stay outside the enforcement.
    for (const key of ['MANAGER', 'SECURITY_OPERATOR', 'EMPLOYEE', 'AUDITOR'] as const) {
      const client = await loginAs(await createUserWithRole(org, key));
      const own = await client.get('/api/v1/auth/me').expect(200);
      expect(dataOf<{ mfaEnrollmentRequired: boolean }>(own).mfaEnrollmentRequired, key).toBe(false);
    }
  });

  it('the Role resource reports the effective value of isPrivileged', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));

    const created = await client
      .post(ROLES, { name: 'Camera admins', dataScope: 'ORGANIZATION', permissions: ['cameras:manage'] })
      .expect(201);
    const role = dataOf<{ id: string; isPrivileged: boolean }>(created);
    expect(role.isPrivileged).toBe(true);

    // Clearing the flag does not make an administrative role unprivileged …
    const cleared = await client.patch(`${ROLES}/${role.id}`, { isPrivileged: false }).expect(200);
    expect(dataOf<{ isPrivileged: boolean }>(cleared).isPrivileged).toBe(true);
    // … removing the administrative permission does.
    const reduced = await client.patch(`${ROLES}/${role.id}`, { permissions: ['cameras:read'] }).expect(200);
    expect(dataOf<{ isPrivileged: boolean }>(reduced).isPrivileged).toBe(false);
    const flagged = await client.patch(`${ROLES}/${role.id}`, { isPrivileged: true }).expect(200);
    expect(dataOf<{ isPrivileged: boolean }>(flagged).isPrivileged).toBe(true);

    const list = await client.get(`${ROLES}?pageSize=100`).expect(200);
    const byKey = new Map(
      dataOf<Array<{ key: string | null; isPrivileged: boolean }>>(list).map((item) => [item.key, item]),
    );
    expect(byKey.get('SUPER_ADMIN')?.isPrivileged).toBe(true);
    expect(byKey.get('ADMIN')?.isPrivileged).toBe(true);
    for (const key of ['MANAGER', 'SECURITY_OPERATOR', 'EMPLOYEE', 'AUDITOR']) {
      expect(byKey.get(key)?.isPrivileged, key).toBe(false);
    }
  });
});

describe('the employee record a login acts as', () => {
  it('cannot be chosen by the login itself through PATCH /users/:id', async () => {
    const org = await createOrganization();
    const orgId = org.organization.id;
    const admin = await createUserWithRole(org, 'SUPER_ADMIN');
    const someone = await createEmployee(orgId);
    const client = await loginAs(admin);

    const link = await client.patch(`${USERS}/${admin.id}`, { employeeId: someone.id });
    expect(link.status).toBe(403);
    expect(errorOf(link).code).toBe('FORBIDDEN');
    expect((await prisma.employee.findUniqueOrThrow({ where: { id: someone.id } })).userId).toBeNull();

    // Another administrator links the record; the login cannot move or drop the link either.
    const second = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    await second.patch(`${USERS}/${admin.id}`, { employeeId: someone.id }).expect(200);
    const other = await createEmployee(orgId);
    expect((await client.patch(`${USERS}/${admin.id}`, { employeeId: other.id })).status).toBe(403);
    expect((await client.patch(`${USERS}/${admin.id}`, { employeeId: null })).status).toBe(403);
    expect((await prisma.employee.findUniqueOrThrow({ where: { id: someone.id } })).userId).toBe(admin.id);

    // Sending the current value, or other fields, is not a change of the link.
    await client
      .patch(`${USERS}/${admin.id}`, { employeeId: someone.id, fullName: 'Renamed Admin' })
      .expect(200);
  });

  it('cannot be chosen by the login itself through PATCH /employees/:id either', async () => {
    const org = await createOrganization({ timezone: 'Asia/Kolkata' });
    const orgId = org.organization.id;
    const admin = await createWorker(org, { role: 'ADMIN' });
    await recordSession(admin.employee, at('2026-11-30 09:40'), at('2026-11-30 18:00'));
    setClock('2026-12-02 12:00');
    const session = await prisma.workSession.findFirstOrThrow({ where: { employeeId: admin.employee.id } });
    const client = await loginAs(admin.user);
    const adjustment = {
      employeeId: admin.employee.id,
      change: {
        type: 'EDIT_SESSION',
        workSessionId: session.id,
        startedAt: at('2026-11-30 09:00').toISOString(),
      },
      reason: 'Fixing my own late arrival',
    };
    await client.post(ADJUSTMENTS, adjustment).expect(403);

    // Unlinking the own login would make the "not your own attendance" rule blind.
    const unlink = await client.patch(`${EMPLOYEES}/${admin.employee.id}`, { userId: null });
    expect(unlink.status).toBe(403);
    await client.post(ADJUSTMENTS, adjustment).expect(403);
    // Attaching the own login to somebody else's record is refused the same way.
    const someone = await createEmployee(orgId);
    expect((await client.patch(`${EMPLOYEES}/${someone.id}`, { userId: admin.user.id })).status).toBe(403);

    const untouched = await prisma.workSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(untouched.startedAt.toISOString()).toBe(at('2026-11-30 09:40').toISOString());
    expect((await prisma.employee.findUniqueOrThrow({ where: { id: admin.employee.id } })).userId).toBe(
      admin.user.id,
    );

    // Links of other people are managed as before, and other fields of the own record too.
    const colleague = await createUser(orgId);
    await client.patch(`${EMPLOYEES}/${someone.id}`, { userId: colleague.id }).expect(200);
    await client.patch(`${EMPLOYEES}/${someone.id}`, { userId: null }).expect(200);
    await client
      .patch(`${EMPLOYEES}/${admin.employee.id}`, { jobTitle: 'Administrator', userId: admin.user.id })
      .expect(200);
  });
});

describe('offboarding', () => {
  it('a manager whose employee record is terminated keeps the own record and loses the team', async () => {
    const org = await createOrganization({ timezone: 'Asia/Kolkata' });
    const manager = await createWorker(org, { role: 'MANAGER', lastName: 'Manager' });
    const report = await createWorker(org, { managerId: manager.employee.id, lastName: 'Report' });
    const reportDayId = await recordSession(report.employee, at('2026-11-30 09:00'), at('2026-11-30 18:00'));
    const ownDayId = await recordSession(manager.employee, at('2026-11-30 09:00'), at('2026-11-30 18:00'));
    setClock('2026-12-02 12:00');

    const reportClient = await loginAs(report.user);
    const filed = await reportClient
      .post(CORRECTIONS, {
        localWorkDate: '2026-12-01',
        change: {
          type: 'ADD_SESSION',
          startedAt: at('2026-12-01 09:00').toISOString(),
          endedAt: at('2026-12-01 18:00').toISOString(),
        },
        reason: 'Forgot to check in',
      })
      .expect(201);
    const correctionId = dataOf<{ id: string }>(filed).id;

    const client = await loginAs(manager.user);
    await client.get(`/api/v1/attendance/${reportDayId}`).expect(200);
    await client.get(`${EMPLOYEES}/${report.employee.id}`).expect(200);

    const admin = await loginAs(await createUserWithRole(org, 'ADMIN'));
    await admin
      .patch(`${EMPLOYEES}/${manager.employee.id}`, { status: 'TERMINATED', terminationDate: '2026-12-01' })
      .expect(200);

    // Same session, next request: the team is gone from every module.
    await client.get(`/api/v1/attendance/${reportDayId}`).expect(404);
    await client.get(`${EMPLOYEES}/${report.employee.id}`).expect(404);
    await client.post(`${CORRECTIONS}/${correctionId}/approve`, {}).expect(404);
    const team = await client.get('/api/v1/attendance?from=2026-11-30&to=2026-11-30').expect(200);
    expect(dataOf<Array<{ employeeId: string }>>(team).map((day) => day.employeeId)).toEqual([
      manager.employee.id,
    ]);
    const queue = await client.get(`${CORRECTIONS}?status=PENDING`).expect(200);
    expect(dataOf<unknown[]>(queue)).toEqual([]);
    const employees = await client.get(EMPLOYEES).expect(200);
    expect(dataOf<Array<{ id: string }>>(employees).map((employee) => employee.id)).toEqual([
      manager.employee.id,
    ]);
    // The own history stays readable; the correction is still pending for somebody else.
    await client.get(`/api/v1/attendance/${ownDayId}`).expect(200);
    expect((await prisma.correctionRequest.findUniqueOrThrow({ where: { id: correctionId } })).status).toBe(
      'PENDING',
    );

    // Reinstating the record restores the team.
    await admin
      .patch(`${EMPLOYEES}/${manager.employee.id}`, { status: 'ACTIVE', terminationDate: null })
      .expect(200);
    await client.get(`/api/v1/attendance/${reportDayId}`).expect(200);
  });
});

describe('correction hints stay inside the reviewer scope', () => {
  it('only organization-wide reviewers join the organization room; site reviewers get a site room', async () => {
    const org = await createOrganization();
    const orgId = org.organization.id;
    const site = await createSite(orgId);
    const siteReviewerRole = await createRole(orgId, {
      dataScope: 'ORGANIZATION',
      permissions: ['corrections:review'],
    });
    const teamReviewerRole = await createRole(orgId, {
      dataScope: 'TEAM',
      permissions: ['corrections:review'],
    });

    const admin = await createUserWithRole(org, 'ADMIN');
    const manager = await createWorker(org, { role: 'MANAGER' });
    const siteReviewer = await createUser(orgId, {
      grants: [{ roleId: siteReviewerRole.id, siteId: site.id }],
    });
    const teamAtSite = await createUser(orgId, {
      grants: [{ roleId: teamReviewerRole.id, siteId: site.id }],
    });

    const orgRoom = rooms.correctionsReview(orgId);
    const siteRoom = rooms.correctionsReviewSite(orgId, site.id);
    expect(roomsForPrincipal(await principalFor(admin.id))).toContain(orgRoom);
    expect(roomsForPrincipal(await principalFor(manager.user.id))).not.toContain(orgRoom);

    const siteRooms = roomsForPrincipal(await principalFor(siteReviewer.id));
    expect(siteRooms).toContain(siteRoom);
    expect(siteRooms).not.toContain(orgRoom);

    const teamRooms = roomsForPrincipal(await principalFor(teamAtSite.id));
    expect(teamRooms).not.toContain(orgRoom);
    expect(teamRooms).not.toContain(siteRoom);
  });

  it('a correction is announced to the reviewers who can open it and to nobody else', async () => {
    const org = await createOrganization({ timezone: 'Asia/Kolkata' });
    const orgId = org.organization.id;
    const site = await createSite(orgId);
    const otherSite = await createSite(orgId);
    const manager = await createWorker(org, { role: 'MANAGER', lastName: 'Own manager' });
    const otherManager = await createWorker(org, { role: 'MANAGER', lastName: 'Other manager' });
    const formerManager = await createWorker(org, { role: 'MANAGER', lastName: 'Former manager' });
    const worker = await createWorker(org, { site, managerId: manager.employee.id });
    const orphan = await createWorker(org, { site: otherSite, managerId: formerManager.employee.id });
    await prisma.employee.update({
      where: { id: formerManager.employee.id },
      data: { status: 'TERMINATED' },
    });
    setClock('2026-12-02 12:00');

    const toRooms = vi.spyOn(realtime, 'emitToRoom');
    const toUser = vi.spyOn(realtime, 'emitToUser');
    const file = async (user: typeof worker.user) => {
      toRooms.mockClear();
      toUser.mockClear();
      const response = await (
        await loginAs(user)
      )
        .post(CORRECTIONS, {
          localWorkDate: '2026-12-01',
          change: {
            type: 'ADD_SESSION',
            startedAt: at('2026-12-01 09:00').toISOString(),
            endedAt: at('2026-12-01 18:00').toISOString(),
          },
          reason: 'Forgot to check in',
        })
        .expect(201);
      const id = dataOf<{ id: string }>(response).id;
      await vi.waitFor(() =>
        expect(toUser.mock.calls.some(([, event]) => event === 'correction.updated')).toBe(true),
      );
      const hint = (calls: unknown[][]) => calls.filter(([, event]) => event === 'correction.updated');
      return {
        id,
        rooms: hint(toRooms.mock.calls).flatMap(([target]) => target as string | string[]),
        users: hint(toUser.mock.calls).map(([userId]) => userId as string),
        payloads: hint([...toRooms.mock.calls, ...toUser.mock.calls]).map(([, , payload]) => payload),
      };
    };

    const first = await file(worker.user);
    expect(first.rooms.sort()).toEqual(
      [rooms.correctionsReview(orgId), rooms.correctionsReviewSite(orgId, site.id)].sort(),
    );
    expect(first.users.sort()).toEqual([manager.user.id, worker.user.id].sort());
    expect(first.users).not.toContain(otherManager.user.id);
    for (const payload of first.payloads) {
      expect(payload).toEqual({
        correctionRequestId: first.id,
        employeeId: worker.employee.id,
        status: 'PENDING',
      });
    }

    // The manager of this employee was terminated: no personal hint for that login.
    const second = await file(orphan.user);
    expect(second.rooms.sort()).toEqual(
      [rooms.correctionsReview(orgId), rooms.correctionsReviewSite(orgId, otherSite.id)].sort(),
    );
    expect(second.users).toEqual([orphan.user.id]);
  });
});
