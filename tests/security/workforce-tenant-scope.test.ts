import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import { loginAs, type ApiClient, type ErrorBody } from '../helpers/api';
import { prisma, truncateAllTables } from '../helpers/db';
import { createDepartment, createOrganization, createSite, createUserWithRole } from '../helpers/factories';
import {
  act,
  assignShift,
  at,
  createShift,
  createWorker,
  recordSession,
  setClock,
  useControlledClock,
} from '../helpers/factories.workforce';

/**
 * Security review (fork B) — tenant isolation, data-scope isolation and mass assignment in the
 * workforce modules (departments, employees, shifts, attendance, corrections, dashboard,
 * reports).
 *
 * `it(...)`      positive controls (pass against the reviewed code, fail if a control regresses).
 * `finding(...)` asserts the SECURE behaviour for a defect found in the review. Skipped by
 *                default; run with SECURITY_FINDINGS=1 to see it fail until the source is fixed
 *                (docs/ops/SECURITY-REVIEW.md, B-nn).
 *
 * tests/setup/setup.ts only resets the database for tests/integration/**, so this file does it.
 */

const finding = process.env.SECURITY_FINDINGS === '1' ? it : it.skip;

useControlledClock();

beforeEach(async () => {
  await truncateAllTables();
  await resetRateLimiters();
});

type Json = Record<string, unknown>;
const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error;
const dataOf = <T>(response: { body: unknown }) => (response.body as { data: T }).data;
const metaOf = (response: { body: unknown }) => (response.body as { meta: { total: number } }).meta;
const iso = (local: string) => at(local).toISOString();
const MONDAY = '2026-11-30';

/**
 * Organization A: site 1 (manager + their report + a site-limited admin), site 2 (an outsider
 * who reports to nobody), an organization-wide admin. Organization B: one admin, one worker.
 * Monday 2026-11-30 has a completed session for report, outsider and the org-B worker;
 * "now" is Wednesday 2026-12-02 12:00 Asia/Kolkata.
 */
async function world() {
  const orgA = await createOrganization({ timezone: 'Asia/Kolkata' });
  const a = orgA.organization.id;
  const site1 = await createSite(a);
  const site2 = await createSite(a);
  const shift = await createShift(a);
  const department = await createDepartment(a);
  const admin = await createUserWithRole(orgA, 'ADMIN');
  const manager = await createWorker(orgA, { role: 'MANAGER', site: site1, shift, lastName: 'Manager' });
  const report = await createWorker(orgA, {
    site: site1,
    shift,
    managerId: manager.employee.id,
    lastName: 'Report',
  });
  const outsider = await createWorker(orgA, { site: site2, shift, lastName: 'Outsider' });
  const siteAdmin = await createWorker(orgA, {
    role: 'ADMIN',
    site: site1,
    grantSiteId: site1.id,
    lastName: 'SiteAdmin',
  });

  const orgB = await createOrganization({ timezone: 'Asia/Kolkata' });
  const b = orgB.organization.id;
  const siteB = await createSite(b);
  const shiftB = await createShift(b);
  const departmentB = await createDepartment(b);
  const adminB = await createUserWithRole(orgB, 'ADMIN');
  const workerB = await createWorker(orgB, { site: siteB });
  const assignmentB = await assignShift(workerB.employee, shiftB, '2030-01-01');

  const reportDayId = await recordSession(report.employee, at(`${MONDAY} 09:00`), at(`${MONDAY} 18:00`));
  const outsiderDayId = await recordSession(outsider.employee, at(`${MONDAY} 09:00`), at(`${MONDAY} 18:00`));
  const foreignDayId = await recordSession(workerB.employee, at(`${MONDAY} 09:00`), at(`${MONDAY} 18:00`));
  setClock('2026-12-02 12:00');

  return {
    orgA,
    a,
    site1,
    site2,
    shift,
    department,
    admin,
    manager,
    report,
    outsider,
    siteAdmin,
    orgB,
    b,
    siteB,
    shiftB,
    departmentB,
    adminB,
    workerB,
    assignmentB,
    reportDayId,
    outsiderDayId,
    foreignDayId,
  };
}

/** The worker files a correction (extend Monday's session to 18:30) through the API. */
async function fileCorrection(client: ApiClient, employeeId: string): Promise<string> {
  const session = await prisma.workSession.findFirstOrThrow({ where: { employeeId } });
  const response = await client
    .post('/api/v1/attendance/corrections', {
      localWorkDate: MONDAY,
      change: { type: 'EDIT_SESSION', workSessionId: session.id, endedAt: iso(`${MONDAY} 18:30`) },
      reason: 'Forgot to check out on time',
    })
    .expect(201);
  return dataOf<{ id: string }>(response).id;
}

const addSession = (day: string) => ({
  type: 'ADD_SESSION',
  startedAt: iso(`${day} 09:00`),
  endedAt: iso(`${day} 17:00`),
});

describe('tenant isolation — another organization is invisible and unreachable', () => {
  it('answers 404 for every :id route of the workforce modules and changes nothing', async () => {
    const w = await world();
    const foreignCorrectionId = await fileCorrection(await loginAs(w.workerB.user), w.workerB.employee.id);
    const client = await loginAs(w.admin); // ADMIN of organization A, organization-wide
    const foreignEmployee = `/api/v1/employees/${w.workerB.employee.id}`;
    const foreignCorrection = `/api/v1/attendance/corrections/${foreignCorrectionId}`;

    const attempts: Array<[method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: Json]> = [
      ['get', foreignEmployee],
      ['patch', foreignEmployee, { firstName: 'Hijacked' }],
      ['get', `${foreignEmployee}/shift-assignments`],
      ['post', `${foreignEmployee}/shift-assignments`, { shiftId: w.shift.id, effectiveFrom: '2026-12-01' }],
      ['delete', `${foreignEmployee}/shift-assignments/${w.assignmentB.id}`],
      ['get', `/api/v1/departments/${w.departmentB.id}`],
      ['patch', `/api/v1/departments/${w.departmentB.id}`, { name: 'Hijacked' }],
      ['delete', `/api/v1/departments/${w.departmentB.id}`],
      ['get', `/api/v1/shifts/${w.shiftB.id}`],
      ['patch', `/api/v1/shifts/${w.shiftB.id}`, { name: 'Hijacked' }],
      ['delete', `/api/v1/shifts/${w.shiftB.id}`],
      ['get', `/api/v1/attendance/${w.foreignDayId}`],
      ['get', foreignCorrection],
      ['post', `${foreignCorrection}/approve`, {}],
      ['post', `${foreignCorrection}/reject`, { note: 'no' }],
      ['post', `${foreignCorrection}/cancel`],
    ];
    for (const [method, path, body] of attempts) {
      const request = client.request(method, path);
      const response = await (body ? request.send(body) : request);
      expect(response.status, `${method.toUpperCase()} ${path}`).toBe(404);
      expect(errorOf(response).code, `${method.toUpperCase()} ${path}`).toBe('NOT_FOUND');
    }

    // Nothing in organization B moved.
    const [employee, department, shift, correction, assignments] = await Promise.all([
      prisma.employee.findUniqueOrThrow({ where: { id: w.workerB.employee.id } }),
      prisma.department.findUniqueOrThrow({ where: { id: w.departmentB.id } }),
      prisma.shift.findUniqueOrThrow({ where: { id: w.shiftB.id } }),
      prisma.correctionRequest.findUniqueOrThrow({ where: { id: foreignCorrectionId } }),
      prisma.employeeShiftAssignment.count({ where: { employeeId: w.workerB.employee.id } }),
    ]);
    expect(employee.firstName).toBe(w.workerB.employee.firstName);
    expect(department.name).toBe(w.departmentB.name);
    expect(department.status).toBe('ACTIVE');
    expect(shift.name).toBe(w.shiftB.name);
    expect(shift.status).toBe('ACTIVE');
    expect(correction.status).toBe('PENDING');
    expect(assignments).toBe(1);
  });

  it('treats an id of another organization in a body exactly like an unknown id (no oracle, no link)', async () => {
    const w = await world();
    const admin = await loginAs(w.admin);
    const reportClient = await loginAs(w.report.user);
    const reportEmployee = `/api/v1/employees/${w.report.employee.id}`;
    let sequence = 0;
    const newEmployee = (extra: Json) => ({
      employeeCode: `SEC-${(sequence += 1)}`,
      firstName: 'Sec',
      lastName: 'Review',
      ...extra,
    });

    /** Each case sends the same request with a foreign id and with a random id. */
    const cases: Array<
      [name: string, foreignId: string, send: (id: string) => PromiseLike<{ status: number; body: unknown }>]
    > = [
      [
        'employee.departmentId',
        w.departmentB.id,
        (id) => admin.post('/api/v1/employees', newEmployee({ departmentId: id })),
      ],
      [
        'employee.managerId',
        w.workerB.employee.id,
        (id) => admin.post('/api/v1/employees', newEmployee({ managerId: id })),
      ],
      ['employee.siteId', w.siteB.id, (id) => admin.post('/api/v1/employees', newEmployee({ siteId: id }))],
      [
        'employee.userId (link a login)',
        w.workerB.user.id,
        (id) => admin.patch(reportEmployee, { userId: id }),
      ],
      [
        'employee.managerId (update)',
        w.workerB.employee.id,
        (id) => admin.patch(reportEmployee, { managerId: id }),
      ],
      [
        'shiftAssignment.shiftId',
        w.shiftB.id,
        (id) =>
          admin.post(`${reportEmployee}/shift-assignments`, { shiftId: id, effectiveFrom: '2031-01-01' }),
      ],
      [
        'department.managerEmployeeId',
        w.workerB.employee.id,
        (id) => admin.post('/api/v1/departments', { name: `Dept ${randomUUID()}`, managerEmployeeId: id }),
      ],
      [
        'department.siteId',
        w.siteB.id,
        (id) => admin.post('/api/v1/departments', { name: `Dept ${randomUUID()}`, siteId: id }),
      ],
      [
        'adjustment.employeeId',
        w.workerB.employee.id,
        (id) =>
          admin.post('/api/v1/attendance/adjustments', {
            employeeId: id,
            change: addSession('2026-12-01'),
            reason: 'Cross-tenant attempt',
          }),
      ],
      ['checkIn.siteId', w.siteB.id, (id) => act(reportClient, 'check-in', { siteId: id })],
    ];

    for (const [name, foreignId, send] of cases) {
      const foreign = await send(foreignId);
      const unknown = await send(randomUUID());
      expect(foreign.status, name).toBe(422);
      expect(unknown.status, name).toBe(422);
      const { requestId: _a, ...foreignError } = errorOf(foreign);
      const { requestId: _b, ...unknownError } = errorOf(unknown);
      expect(foreignError, name).toEqual(unknownError);
    }

    // No row of organization A references organization B, and B gained nothing.
    const crossLinked = await prisma.employee.count({
      where: {
        organizationId: w.a,
        OR: [
          { departmentId: w.departmentB.id },
          { managerId: w.workerB.employee.id },
          { siteId: w.siteB.id },
          { userId: w.workerB.user.id },
        ],
      },
    });
    expect(crossLinked).toBe(0);
    expect(await prisma.employeeShiftAssignment.count({ where: { shiftId: w.shiftB.id } })).toBe(1);
    expect(await prisma.department.count({ where: { organizationId: w.a } })).toBe(1);
    expect(await prisma.workSession.count({ where: { employeeId: w.workerB.employee.id } })).toBe(1);
    expect(await prisma.workSession.count({ where: { siteId: w.siteB.id, organizationId: w.a } })).toBe(0);
  });

  it('returns nothing for list, report and export filters that name another organization', async () => {
    const w = await world();
    const client = await loginAs(w.admin);
    const foreign = w.workerB.employee.id;
    const range = `from=${MONDAY}&to=${MONDAY}`;

    for (const path of [
      `/api/v1/employees?managerId=${foreign}`,
      `/api/v1/employees?departmentId=${w.departmentB.id}`,
      `/api/v1/employees?siteId=${w.siteB.id}`,
      `/api/v1/attendance?employeeId=${foreign}`,
      `/api/v1/attendance?siteId=${w.siteB.id}`,
      `/api/v1/attendance/corrections?scope=review&employeeId=${foreign}`,
      `/api/v1/reports/attendance?${range}&employeeId=${foreign}`,
      `/api/v1/reports/working-hours?${range}&departmentId=${w.departmentB.id}`,
      `/api/v1/reports/camera-health?${range}&siteId=${w.siteB.id}`,
      `/api/v1/departments?siteId=${w.siteB.id}`,
    ]) {
      const response = await client.get(path).expect(200);
      expect(metaOf(response).total, path).toBe(0);
    }

    const exported = await client
      .post('/api/v1/reports/exports', {
        report: 'attendance',
        filters: { from: MONDAY, to: MONDAY, employeeId: foreign },
      })
      .expect(200);
    const lines = exported.text.trim().split('\r\n');
    expect(lines).toHaveLength(1); // header only

    // Unfiltered lists never contain organization B either.
    const employees = await client.get('/api/v1/employees?pageSize=100').expect(200);
    const ids = dataOf<Array<{ id: string }>>(employees).map((employee) => employee.id);
    expect(ids).not.toContain(foreign);
    const days = await client.get('/api/v1/attendance?pageSize=100').expect(200);
    expect(dataOf<Array<{ id: string }>>(days).map((day) => day.id)).not.toContain(w.foreignDayId);
  });
});

describe('data scope — TEAM, site-limited and SELF callers inside one organization', () => {
  it('confines a TEAM-scoped manager to self and direct reports in every module', async () => {
    const w = await world();
    const outsiderCorrectionId = await fileCorrection(await loginAs(w.outsider.user), w.outsider.employee.id);
    const client = await loginAs(w.manager.user);
    const team = [w.manager.employee.id, w.report.employee.id].sort();
    const outsider = w.outsider.employee.id;
    const range = `from=${MONDAY}&to=${MONDAY}`;

    // employees
    const employees = await client.get('/api/v1/employees?pageSize=100').expect(200);
    expect(
      dataOf<Array<{ id: string }>>(employees)
        .map((employee) => employee.id)
        .sort(),
    ).toEqual(team);
    await client.get(`/api/v1/employees/${outsider}`).expect(404);
    await client.get(`/api/v1/employees/${outsider}/shift-assignments`).expect(404);
    await client
      .get(`/api/v1/employees?q=Outsider`)
      .expect(200)
      .then((response) => {
        expect(metaOf(response).total).toBe(0);
      });
    await client.patch(`/api/v1/employees/${w.report.employee.id}`, { firstName: 'X' }).expect(403);

    // attendance
    const days = await client.get(`/api/v1/attendance?${range}`).expect(200);
    expect(dataOf<Array<{ employeeId: string }>>(days).map((day) => day.employeeId)).toEqual([
      w.report.employee.id,
    ]);
    await client
      .get(`/api/v1/attendance?${range}&employeeId=${outsider}`)
      .expect(200)
      .then((response) => {
        expect(metaOf(response).total).toBe(0);
      });
    await client.get(`/api/v1/attendance/${w.reportDayId}`).expect(200);
    await client.get(`/api/v1/attendance/${w.outsiderDayId}`).expect(404);
    await client
      .post('/api/v1/attendance/adjustments', {
        employeeId: w.report.employee.id,
        change: addSession('2026-12-01'),
        reason: 'Managers cannot adjust',
      })
      .expect(403);

    // reports + export + dashboard use the same scope
    for (const path of [`/api/v1/reports/attendance?${range}`, `/api/v1/reports/working-hours?${range}`]) {
      const report = await client.get(`${path}&pageSize=100`).expect(200);
      const reported = dataOf<Array<{ employeeId: string }>>(report).map((row) => row.employeeId);
      expect(reported.length, path).toBeGreaterThan(0);
      expect(reported, path).not.toContain(outsider);
      expect(
        reported.every((id) => team.includes(id)),
        path,
      ).toBe(true);
    }
    const exported = await client
      .post('/api/v1/reports/exports', { report: 'attendance', filters: { from: MONDAY, to: MONDAY } })
      .expect(200);
    expect(exported.text).toContain(w.report.employee.employeeCode);
    expect(exported.text).not.toContain(w.outsider.employee.employeeCode);
    const dashboard = await client.get(`/api/v1/dashboard/summary?date=${MONDAY}`).expect(200);
    const summary = dataOf<{
      attendance: { present: number; activeEmployees: number };
      exceptions: Array<{ employeeId: string }>;
      recentActivity: unknown;
      pendingCorrections: number;
    }>(dashboard);
    expect(summary.attendance.activeEmployees).toBe(2);
    expect(summary.attendance.present).toBe(1);
    expect(summary.exceptions.map((item) => item.employeeId)).not.toContain(outsider);
    expect(summary.recentActivity).toBeNull(); // audit:read is not held
    expect(summary.pendingCorrections).toBe(0); // the outsider's request is not theirs to review

    // corrections of an employee outside the team
    const queue = await client.get('/api/v1/attendance/corrections?scope=review').expect(200);
    expect(metaOf(queue).total).toBe(0);
    const correction = `/api/v1/attendance/corrections/${outsiderCorrectionId}`;
    await client.get(correction).expect(404);
    await client.post(`${correction}/approve`, {}).expect(404);
    await client.post(`${correction}/reject`, { note: 'no' }).expect(404);
    await client.post(`${correction}/cancel`).expect(404);
    const stored = await prisma.correctionRequest.findUniqueOrThrow({ where: { id: outsiderCorrectionId } });
    expect(stored.status).toBe('PENDING');
  });

  it('confines a site-limited ADMIN to the site: no read, no adjustment, no moving people out', async () => {
    const w = await world();
    const client = await loginAs(w.siteAdmin.user);
    const outsider = w.outsider.employee.id;

    const employees = await client.get('/api/v1/employees?pageSize=100').expect(200);
    const listed = dataOf<Array<{ id: string; siteId: string | null }>>(employees);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((employee) => employee.siteId === w.site1.id)).toBe(true);
    await client.get(`/api/v1/employees/${outsider}`).expect(404);
    await client.patch(`/api/v1/employees/${outsider}`, { firstName: 'Hijacked' }).expect(404);
    await client
      .post(`/api/v1/employees/${outsider}/shift-assignments`, {
        shiftId: w.shift.id,
        effectiveFrom: '2031-01-01',
      })
      .expect(404);

    const days = await client.get('/api/v1/attendance?pageSize=100').expect(200);
    expect(dataOf<Array<{ id: string }>>(days).map((day) => day.id)).not.toContain(w.outsiderDayId);
    await client.get(`/api/v1/attendance/${w.outsiderDayId}`).expect(404);
    const adjustment = await client.post('/api/v1/attendance/adjustments', {
      employeeId: outsider,
      change: addSession('2026-12-01'),
      reason: 'Out of site scope',
    });
    expect(adjustment.status).toBe(422);
    expect(await prisma.workSession.count({ where: { employeeId: outsider } })).toBe(1);

    // Moving an employee out of the site, or creating one outside it, is refused and rolled back.
    await client.patch(`/api/v1/employees/${w.report.employee.id}`, { siteId: w.site2.id }).expect(403);
    await client.patch(`/api/v1/employees/${w.report.employee.id}`, { siteId: null }).expect(403);
    const unchanged = await prisma.employee.findUniqueOrThrow({ where: { id: w.report.employee.id } });
    expect(unchanged.siteId).toBe(w.site1.id);
    const before = await prisma.employee.count({ where: { organizationId: w.a } });
    await client
      .post('/api/v1/employees', {
        employeeCode: 'OUT-1',
        firstName: 'Out',
        lastName: 'Side',
        siteId: w.site2.id,
      })
      .expect(403);
    await client
      .post('/api/v1/employees', { employeeCode: 'OUT-2', firstName: 'No', lastName: 'Site' })
      .expect(403);
    expect(await prisma.employee.count({ where: { organizationId: w.a } })).toBe(before);

    // Organization-wide reference data cannot be managed with a site grant.
    await client.post('/api/v1/departments', { name: 'Site department' }).expect(403);
    await client
      .post('/api/v1/shifts', {
        name: 'Site shift',
        startLocalTime: '08:00',
        endLocalTime: '16:00',
        workDays: [1],
      })
      .expect(403);
    await client.patch(`/api/v1/shifts/${w.shift.id}`, { lateGraceMinutes: 240 }).expect(403);
    await client.delete(`/api/v1/departments/${w.department.id}`).expect(403);
  });

  it('gives a SELF-scoped employee nothing but their own records', async () => {
    const w = await world();
    const outsiderCorrectionId = await fileCorrection(await loginAs(w.outsider.user), w.outsider.employee.id);
    const client = await loginAs(w.report.user);
    const outsider = w.outsider.employee.id;
    const range = `from=${MONDAY}&to=${MONDAY}`;

    await client.get('/api/v1/employees').expect(403);
    await client.get(`/api/v1/employees/${outsider}`).expect(403);
    await client.get(`/api/v1/employees/${outsider}/shift-assignments`).expect(403);
    await client.get(`/api/v1/employees/${w.report.employee.id}/shift-assignments`).expect(200);
    await client.get('/api/v1/employees/me').expect(200);
    await client.get('/api/v1/departments').expect(403);
    await client.get('/api/v1/shifts').expect(403);

    await client.get('/api/v1/attendance').expect(403);
    await client.get(`/api/v1/attendance/${w.reportDayId}`).expect(200);
    await client.get(`/api/v1/attendance/${w.outsiderDayId}`).expect(404);
    const own = await client.get('/api/v1/attendance/me?pageSize=100').expect(200);
    expect(
      dataOf<Array<{ employeeId: string }>>(own).every((day) => day.employeeId === w.report.employee.id),
    ).toBe(true);

    await client.get(`/api/v1/reports/attendance?${range}`).expect(403);
    await client.get(`/api/v1/reports/working-hours?${range}`).expect(403);
    await client.get(`/api/v1/reports/camera-health?${range}`).expect(403);
    await client
      .post('/api/v1/reports/exports', { report: 'attendance', filters: { from: MONDAY, to: MONDAY } })
      .expect(403);
    await client.get('/api/v1/dashboard/summary').expect(403);

    await client.get('/api/v1/attendance/corrections?scope=review').expect(403);
    const correction = `/api/v1/attendance/corrections/${outsiderCorrectionId}`;
    await client.get(correction).expect(404);
    await client.post(`${correction}/cancel`).expect(404);
    await client.post(`${correction}/approve`, {}).expect(403);
    await client.post(`${correction}/reject`, { note: 'no' }).expect(403);
    await client
      .post('/api/v1/attendance/adjustments', {
        employeeId: w.report.employee.id,
        change: addSession('2026-12-01'),
        reason: 'Employees cannot adjust',
      })
      .expect(403);
    const mine = await client.get('/api/v1/attendance/corrections').expect(200);
    expect(metaOf(mine).total).toBe(0);
    expect(
      (await prisma.correctionRequest.findUniqueOrThrow({ where: { id: outsiderCorrectionId } })).status,
    ).toBe('PENDING');
  });
});

describe('offboarding', () => {
  finding('B-04 a manager whose employee record is TERMINATED loses access to the team', async () => {
    const w = await world();
    const reportCorrectionId = await fileCorrection(await loginAs(w.report.user), w.report.employee.id);
    const manager = await loginAs(w.manager.user);
    await manager.get(`/api/v1/attendance/${w.reportDayId}`).expect(200); // before: in scope

    // HR terminates the manager's employee record (employees:manage). The login is a separate
    // record (users:manage) and stays ACTIVE with all its sessions and role grants.
    const admin = await loginAs(w.admin);
    await admin
      .patch(`/api/v1/employees/${w.manager.employee.id}`, {
        status: 'TERMINATED',
        terminationDate: '2026-12-01',
      })
      .expect(200);

    // Secure behaviour: the TEAM scope derived from a terminated employee record is gone
    // (or the login was disabled / its sessions revoked together with the termination).
    const day = await manager.get(`/api/v1/attendance/${w.reportDayId}`);
    const employee = await manager.get(`/api/v1/employees/${w.report.employee.id}`);
    const approval = await manager.post(`/api/v1/attendance/corrections/${reportCorrectionId}/approve`, {});
    expect({ day: day.status, employee: employee.status, approval: approval.status }).not.toEqual({
      day: 200,
      employee: 200,
      approval: 200,
    });
    expect([day.status, employee.status, approval.status]).not.toContain(200);
  });
});

describe('mass assignment — request bodies are strict', () => {
  it('rejects server-controlled and unknown fields with 400 on every workforce mutation', async () => {
    const w = await world();
    const admin = await loginAs(w.admin);
    const employee = await loginAs(w.report.user);
    const correctionId = await fileCorrection(await loginAs(w.outsider.user), w.outsider.employee.id);
    const validEmployee = { employeeCode: 'MASS-1', firstName: 'Mass', lastName: 'Assign' };
    const validShift = { name: 'Mass shift', startLocalTime: '08:00', endLocalTime: '16:00', workDays: [1] };
    const session = await prisma.workSession.findFirstOrThrow({
      where: { employeeId: w.report.employee.id },
    });
    const validCorrection = {
      localWorkDate: MONDAY,
      change: { type: 'EDIT_SESSION', workSessionId: session.id, endedAt: iso(`${MONDAY} 18:30`) },
      reason: 'Forgot to check out on time',
    };
    const validAdjustment = {
      employeeId: w.outsider.employee.id,
      change: addSession('2026-12-01'),
      reason: 'Valid adjustment body',
    };

    const attempts: Array<[name: string, send: () => PromiseLike<{ status: number; body: unknown }>]> = [
      [
        'employee.organizationId',
        () => admin.post('/api/v1/employees', { ...validEmployee, organizationId: w.b }),
      ],
      ['employee.id', () => admin.post('/api/v1/employees', { ...validEmployee, id: randomUUID() })],
      [
        'employee.userId on create',
        () => admin.post('/api/v1/employees', { ...validEmployee, userId: w.admin.id }),
      ],
      [
        'employee.createdAt',
        () => admin.post('/api/v1/employees', { ...validEmployee, createdAt: '2020-01-01T00:00:00Z' }),
      ],
      [
        'employee patch organizationId',
        () =>
          admin.patch(`/api/v1/employees/${w.report.employee.id}`, { firstName: 'A', organizationId: w.b }),
      ],
      [
        'department.organizationId',
        () => admin.post('/api/v1/departments', { name: 'Mass', organizationId: w.b }),
      ],
      [
        'department.status on create',
        () => admin.post('/api/v1/departments', { name: 'Mass', status: 'ARCHIVED' }),
      ],
      ['shift.organizationId', () => admin.post('/api/v1/shifts', { ...validShift, organizationId: w.b })],
      [
        'assignment.employeeId',
        () =>
          admin.post(`/api/v1/employees/${w.report.employee.id}/shift-assignments`, {
            shiftId: w.shift.id,
            effectiveFrom: '2031-01-01',
            employeeId: w.outsider.employee.id,
          }),
      ],
      [
        'checkIn.employeeId (act for someone else)',
        () => act(employee, 'check-in', { employeeId: w.outsider.employee.id }),
      ],
      ['checkIn.at', () => act(employee, 'check-in', { at: iso(`${MONDAY} 09:00`) })],
      ['checkIn.occurredAt', () => act(employee, 'check-in', { occurredAt: iso(`${MONDAY} 09:00`) })],
      ['checkIn.source', () => act(employee, 'check-in', { source: 'ADMIN_MANUAL' })],
      ['checkOut.employeeId', () => act(employee, 'check-out', { employeeId: w.outsider.employee.id })],
      ['breakStart.employeeId', () => act(employee, 'breaks/start', { employeeId: w.outsider.employee.id })],
      ['breakEnd.endedAt', () => act(employee, 'breaks/end', { endedAt: iso(`${MONDAY} 09:00`) })],
      [
        'correction.status',
        () => employee.post('/api/v1/attendance/corrections', { ...validCorrection, status: 'APPROVED' }),
      ],
      [
        'correction.employeeId',
        () =>
          employee.post('/api/v1/attendance/corrections', {
            ...validCorrection,
            employeeId: w.outsider.employee.id,
          }),
      ],
      [
        'correction.change extra key',
        () =>
          employee.post('/api/v1/attendance/corrections', {
            ...validCorrection,
            change: { ...validCorrection.change, employeeId: w.outsider.employee.id },
          }),
      ],
      [
        'adjustment.actorUserId',
        () =>
          admin.post('/api/v1/attendance/adjustments', {
            ...validAdjustment,
            actorUserId: w.manager.user.id,
          }),
      ],
      [
        'adjustment.source',
        () => admin.post('/api/v1/attendance/adjustments', { ...validAdjustment, source: 'EMPLOYEE_MANUAL' }),
      ],
      [
        'approve.status',
        () => admin.post(`/api/v1/attendance/corrections/${correctionId}/approve`, { status: 'REJECTED' }),
      ],
      [
        'approve.reviewedById',
        () =>
          admin.post(`/api/v1/attendance/corrections/${correctionId}/approve`, {
            reviewedById: w.manager.user.id,
          }),
      ],
      [
        'export.filters.organizationId',
        () =>
          admin.post('/api/v1/reports/exports', {
            report: 'attendance',
            filters: { from: MONDAY, to: MONDAY, organizationId: w.b },
          }),
      ],
      [
        'export.limit',
        () =>
          admin.post('/api/v1/reports/exports', {
            report: 'attendance',
            filters: { from: MONDAY, to: MONDAY },
            limit: 1e9,
          }),
      ],
    ];
    for (const [name, send] of attempts) {
      const response = await send();
      expect(response.status, name).toBe(400);
      expect(errorOf(response).code, name).toBe('VALIDATION_ERROR');
    }

    // None of the rejected requests wrote anything.
    expect(await prisma.employee.count({ where: { employeeCode: 'MASS-1' } })).toBe(0);
    expect(await prisma.department.count({ where: { name: 'Mass' } })).toBe(0);
    expect(await prisma.shift.count({ where: { name: 'Mass shift' } })).toBe(0);
    expect(await prisma.workSession.count({ where: { employeeId: w.report.employee.id } })).toBe(1);
    expect(await prisma.correctionRequest.count({ where: { employeeId: w.report.employee.id } })).toBe(0);
    expect((await prisma.correctionRequest.findUniqueOrThrow({ where: { id: correctionId } })).status).toBe(
      'PENDING',
    );
  });
});
