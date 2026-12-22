import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import { rooms, roomsForPrincipal } from '../../src/realtime';
import { loginAs, type ApiClient, type ErrorBody } from '../helpers/api';
import { auditRows, prisma, truncateAllTables } from '../helpers/db';
import { createOrganization, createSite, createUserWithRole, principalFor } from '../helpers/factories';
import {
  act,
  at,
  createShift,
  createWorker,
  recordSession,
  setClock,
  useControlledClock,
} from '../helpers/factories.workforce';

/**
 * Security review (fork B) — integrity of attendance records: who can write whose attendance,
 * with which time, how often, and whether history can be rewritten.
 *
 * `it(...)`      positive controls (pass against the reviewed code).
 * `finding(...)` asserts the SECURE behaviour for a defect found in the review. Skipped by
 *                default so the suite stays green; run with SECURITY_FINDINGS=1 to see it fail
 *                until the application source is fixed (docs/ops/SECURITY-REVIEW.md, B-nn).
 *
 * tests/setup/setup.ts only resets the database for tests/integration/**, so this file does it.
 */
const finding = process.env.SECURITY_FINDINGS === '1' ? it : it.skip;

useControlledClock();

beforeEach(async () => {
  await truncateAllTables();
  await resetRateLimiters();
});

const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error;
const dataOf = <T>(response: { body: unknown }) => (response.body as { data: T }).data;
const iso = (local: string) => at(local).toISOString();
const MONDAY = '2026-11-30';
const ADJUSTMENTS = '/api/v1/attendance/adjustments';
const CORRECTIONS = '/api/v1/attendance/corrections';

async function world() {
  const org = await createOrganization({ timezone: 'Asia/Kolkata' });
  const site = await createSite(org.organization.id);
  const shift = await createShift(org.organization.id);
  const manager = await createWorker(org, { role: 'MANAGER', site, shift, lastName: 'Manager' });
  const worker = await createWorker(org, { site, shift, managerId: manager.employee.id, lastName: 'Worker' });
  const colleague = await createWorker(org, {
    site,
    shift,
    managerId: manager.employee.id,
    lastName: 'Colleague',
  });
  const admin = await createUserWithRole(org, 'ADMIN'); // no employee record
  const adminWorker = await createWorker(org, { role: 'ADMIN', site, shift, lastName: 'AdminWorker' });
  return { org, site, shift, manager, worker, colleague, admin, adminWorker };
}

const sessionOf = (employeeId: string) => prisma.workSession.findFirstOrThrow({ where: { employeeId } });

async function fileCorrection(client: ApiClient, employeeId: string): Promise<string> {
  const session = await sessionOf(employeeId);
  const response = await client
    .post(CORRECTIONS, {
      localWorkDate: MONDAY,
      change: { type: 'EDIT_SESSION', workSessionId: session.id, endedAt: iso(`${MONDAY} 18:30`) },
      reason: 'Forgot to check out on time',
    })
    .expect(201);
  return dataOf<{ id: string }>(response).id;
}

describe('employee actions — the caller, the server clock, exactly once', () => {
  it('records the SERVER time for the caller only; the client-reported time is context', async () => {
    const w = await world();
    const client = await loginAs(w.worker.user);
    const now = setClock(`${MONDAY} 09:40`); // 30 minutes after the grace period

    // The client claims it is 08:55 (on time). The record must say 09:40 and late.
    const response = await act(client, 'check-in', { clientTime: iso(`${MONDAY} 08:55`) }).expect(201);
    const today = dataOf<{
      openSession: { startedAt: string };
      day: { isLate: boolean; flaggedForReview: boolean };
    }>(response);
    expect(today.openSession.startedAt).toBe(now.toISOString());
    expect(today.day.isLate).toBe(true);
    expect(today.day.flaggedForReview).toBe(true); // clock skew is surfaced to reviewers

    const sessions = await prisma.workSession.findMany({ where: { organizationId: w.org.organization.id } });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ employeeId: w.worker.employee.id, source: 'EMPLOYEE_MANUAL' });
    expect(sessions[0]?.startedAt.toISOString()).toBe(now.toISOString());
    const event = await prisma.attendanceEvent.findFirstOrThrow({
      where: { employeeId: w.worker.employee.id },
    });
    expect(event).toMatchObject({ eventType: 'CHECK_IN', actorUserId: w.worker.user.id });
    expect(event.occurredAt.toISOString()).toBe(now.toISOString());
    expect(event.clientReportedAt?.toISOString()).toBe(iso(`${MONDAY} 08:55`));
  });

  it('requires an Idempotency-Key, and a key never leaks across users or operations', async () => {
    const w = await world();
    setClock(`${MONDAY} 09:00`);
    const first = await loginAs(w.worker.user);
    const second = await loginAs(w.colleague.user);

    const missing = await first.post('/api/v1/attendance/check-in', {});
    expect(missing.status).toBe(400);
    expect(errorOf(missing).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    const malformed = await first
      .post('/api/v1/attendance/check-in', {})
      .set('Idempotency-Key', "x' OR 1=1--");
    expect(malformed.status).toBe(400);
    expect(await prisma.workSession.count()).toBe(0);

    const key = randomUUID();
    const original = await act(first, 'check-in', {}, key).expect(201);
    const replay = await act(first, 'check-in', {}, key).expect(201);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.body).toEqual(original.body);

    // The SAME key value from another user is that user's own, fresh request: no replay of the
    // first user's response (which would disclose their attendance), and their own check-in.
    const other = await act(second, 'check-in', {}, key).expect(201);
    expect(other.headers['idempotency-replayed']).toBeUndefined();
    const otherToday = dataOf<{ day: { employeeId: string } }>(other);
    expect(otherToday.day.employeeId).toBe(w.colleague.employee.id);

    // Same key, another operation: evaluated on its own (check-out succeeds once).
    await act(first, 'check-out', {}, key).expect(200);
    // Same key, same operation, different body: refused.
    const reused = await act(first, 'check-in', { note: 'different body' }, key);
    expect(reused.status).toBe(409);
    expect(errorOf(reused).code).toBe('IDEMPOTENCY_KEY_REUSED');

    expect(await prisma.workSession.count({ where: { employeeId: w.worker.employee.id } })).toBe(1);
    expect(await prisma.workSession.count({ where: { employeeId: w.colleague.employee.id } })).toBe(1);
  });

  it('racing check-ins create one session; the database refuses a second open session on its own', async () => {
    const w = await world();
    setClock(`${MONDAY} 09:00`);
    const client = await loginAs(w.worker.user);

    const responses = await Promise.all(Array.from({ length: 6 }, () => act(client, 'check-in', {})));
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses.filter((status) => status === 201)).toHaveLength(1);
    expect(statuses.filter((status) => status === 409)).toHaveLength(5);
    expect(statuses.some((status) => status >= 500)).toBe(false);

    const open = await prisma.workSession.findMany({
      where: { employeeId: w.worker.employee.id, endedAt: null, voidedAt: null },
    });
    expect(open).toHaveLength(1);

    // Database backstop (partial unique index), independent of any application lock.
    await expect(
      prisma.workSession.create({
        data: {
          organizationId: w.org.organization.id,
          employeeId: w.worker.employee.id,
          attendanceDayId: open[0]!.attendanceDayId,
          startedAt: at(`${MONDAY} 09:05`),
          source: 'EMPLOYEE_MANUAL',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});

describe('corrections and adjustments — segregation of duties and append-only history', () => {
  it('nobody decides their own correction request, and a decision is final', async () => {
    const w = await world();
    await recordSession(w.manager.employee, at(`${MONDAY} 09:00`), at(`${MONDAY} 18:00`));
    await recordSession(w.worker.employee, at(`${MONDAY} 09:00`), at(`${MONDAY} 18:00`));
    setClock('2026-12-02 12:00');
    const managerClient = await loginAs(w.manager.user);
    const workerClient = await loginAs(w.worker.user);
    const adminClient = await loginAs(w.admin);

    // The manager (corrections:review, TEAM scope includes their own record) files a request.
    const ownId = await fileCorrection(managerClient, w.manager.employee.id);
    const own = await managerClient.post(`${CORRECTIONS}/${ownId}/approve`, {});
    expect(own.status).toBe(403);
    await managerClient.post(`${CORRECTIONS}/${ownId}/reject`, { note: 'self' }).expect(403);
    const queue = await managerClient.get(`${CORRECTIONS}?scope=review`).expect(200);
    expect(dataOf<Array<{ id: string }>>(queue).map((item) => item.id)).not.toContain(ownId);
    expect((await prisma.correctionRequest.findUniqueOrThrow({ where: { id: ownId } })).status).toBe(
      'PENDING',
    );

    // The worker cannot approve (no permission), the manager can — exactly once.
    const workerRequestId = await fileCorrection(workerClient, w.worker.employee.id);
    await workerClient.post(`${CORRECTIONS}/${workerRequestId}/approve`, {}).expect(403);
    const decisions = await Promise.all([
      managerClient.post(`${CORRECTIONS}/${workerRequestId}/approve`, {}),
      adminClient.post(`${CORRECTIONS}/${workerRequestId}/approve`, {}),
      adminClient.post(`${CORRECTIONS}/${workerRequestId}/reject`, { note: 'racing rejection' }),
    ]);
    expect(decisions.map((response) => response.status).sort()).toEqual([200, 409, 409]);

    // Final: no second decision, no cancellation, by anyone.
    await managerClient
      .post(`${CORRECTIONS}/${workerRequestId}/reject`, { note: 'changed my mind' })
      .expect(409);
    await adminClient.post(`${CORRECTIONS}/${workerRequestId}/approve`, {}).expect(409);
    await workerClient.post(`${CORRECTIONS}/${workerRequestId}/cancel`).expect(409);
    const decided = await prisma.correctionRequest.findUniqueOrThrow({ where: { id: workerRequestId } });
    expect(['APPROVED', 'REJECTED']).toContain(decided.status);
    expect(decided.reviewedById).not.toBe(w.worker.user.id);
    // The change was applied exactly once if the approval won the race, never otherwise.
    const adjustments = await prisma.attendanceEvent.count({
      where: { employeeId: w.worker.employee.id, eventType: 'ADMIN_ADJUSTMENT' },
    });
    expect(adjustments).toBe(decided.status === 'APPROVED' ? 1 : 0);
  });

  it('an adjustment needs attendance:manage in scope, never targets the caller, and only appends history', async () => {
    const w = await world();
    await recordSession(w.worker.employee, at(`${MONDAY} 09:40`), at(`${MONDAY} 18:00`));
    await recordSession(w.adminWorker.employee, at(`${MONDAY} 09:40`), at(`${MONDAY} 18:00`));
    setClock('2026-12-02 12:00');
    const workerSession = await sessionOf(w.worker.employee.id);
    const ownSession = await sessionOf(w.adminWorker.employee.id);
    const edit = (workSessionId: string) => ({
      type: 'EDIT_SESSION',
      workSessionId,
      startedAt: iso(`${MONDAY} 09:00`),
    });

    // Managers and employees have no attendance:manage.
    for (const user of [w.manager.user, w.worker.user]) {
      const client = await loginAs(user);
      await client
        .post(ADJUSTMENTS, {
          employeeId: w.worker.employee.id,
          change: edit(workerSession.id),
          reason: 'No permission',
        })
        .expect(403);
    }

    // An administrator cannot adjust their own attendance…
    const adminClient = await loginAs(w.adminWorker.user);
    const self = await adminClient.post(ADJUSTMENTS, {
      employeeId: w.adminWorker.employee.id,
      change: edit(ownSession.id),
      reason: 'Fixing my own late arrival',
    });
    expect(self.status).toBe(403);
    // …nor smuggle someone else's session into an adjustment for a different employee.
    const mismatched = await adminClient.post(ADJUSTMENTS, {
      employeeId: w.worker.employee.id,
      change: edit(ownSession.id),
      reason: 'Session of another employee',
    });
    expect(mismatched.status).toBe(422);
    expect((await sessionOf(w.adminWorker.employee.id)).startedAt.toISOString()).toBe(iso(`${MONDAY} 09:40`));

    // A legitimate adjustment appends an ADMIN_ADJUSTMENT event and leaves earlier events intact.
    const before = await prisma.attendanceEvent.findMany({
      where: { employeeId: w.worker.employee.id },
      orderBy: { id: 'asc' },
    });
    await adminClient
      .post(ADJUSTMENTS, {
        employeeId: w.worker.employee.id,
        change: edit(workerSession.id),
        reason: 'Gate log shows 09:00',
      })
      .expect(201);
    const after = await prisma.attendanceEvent.findMany({
      where: { employeeId: w.worker.employee.id },
      orderBy: { id: 'asc' },
    });
    expect(after).toHaveLength(before.length + 1);
    for (const original of before) {
      expect(after.find((event) => event.id === original.id)).toEqual(original);
    }
    const appended = after.find((event) => !before.some((original) => original.id === event.id));
    expect(appended).toMatchObject({
      eventType: 'ADMIN_ADJUSTMENT',
      source: 'ADMIN_MANUAL',
      actorUserId: w.adminWorker.user.id,
    });
    const audits = await auditRows(w.org.organization.id, 'attendance.adjusted');
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actorUserId).toBe(w.adminWorker.user.id);

    // The database itself refuses to rewrite or delete attendance history and audit rows.
    await expect(
      prisma.attendanceEvent.update({ where: { id: before[0]!.id }, data: { note: 'rewritten' } }),
    ).rejects.toThrow(/append-only/);
    await expect(
      prisma.attendanceEvent.deleteMany({ where: { employeeId: w.worker.employee.id } }),
    ).rejects.toThrow(/append-only/);
    await expect(
      prisma.auditLog.deleteMany({ where: { organizationId: w.org.organization.id } }),
    ).rejects.toThrow(/append-only/);
  });

  finding(
    'B-01 an administrator cannot adjust their own attendance by unlinking their login first',
    async () => {
      const w = await world();
      await recordSession(w.adminWorker.employee, at(`${MONDAY} 09:40`), at(`${MONDAY} 18:00`));
      setClock('2026-12-02 12:00');
      const client = await loginAs(w.adminWorker.user);
      const ownEmployee = `/api/v1/employees/${w.adminWorker.employee.id}`;
      const session = await sessionOf(w.adminWorker.employee.id);
      const adjustment = {
        employeeId: w.adminWorker.employee.id,
        change: { type: 'EDIT_SESSION', workSessionId: session.id, startedAt: iso(`${MONDAY} 09:00`) },
        reason: 'Fixing my own late arrival',
      };

      await client.post(ADJUSTMENTS, adjustment).expect(403); // the direct attempt is refused

      // Bypass: employees:manage lets the caller unlink their own login, which makes
      // `principal.employeeId` null and defeats the "not your own attendance" check.
      const unlink = await client.patch(ownEmployee, { userId: null });
      const bypass = await client.post(ADJUSTMENTS, adjustment);
      await client.patch(ownEmployee, { userId: w.adminWorker.user.id });

      // Secure behaviour: the self-unlink is refused, or the adjustment still is.
      expect({ unlink: unlink.status, adjustment: bypass.status }).not.toEqual({
        unlink: 200,
        adjustment: 201,
      });
      expect((await sessionOf(w.adminWorker.employee.id)).startedAt.toISOString()).toBe(
        iso(`${MONDAY} 09:40`),
      );
    },
  );
});

describe('realtime hints stay inside the data scope', () => {
  it('gives TEAM- and SELF-scoped readers no organization-wide attendance room', async () => {
    const w = await world();
    const org = w.org.organization.id;
    for (const user of [w.manager.user, w.worker.user]) {
      const joined = roomsForPrincipal(await principalFor(user.id));
      expect(joined).not.toContain(rooms.attendanceAll(org));
      expect(joined).not.toContain(rooms.attendanceSite(org, w.site.id));
      expect(joined).toContain(rooms.user(user.id));
    }
    expect(roomsForPrincipal(await principalFor(w.admin.id))).toContain(rooms.attendanceAll(org));
    // A room name always embeds the organization id of the principal.
    const other = await createOrganization();
    const foreignAdmin = await createUserWithRole(other, 'ADMIN');
    const foreignRooms = roomsForPrincipal(await principalFor(foreignAdmin.id));
    expect(foreignRooms.some((room) => room.includes(org))).toBe(false);
  });

  finding('B-02 a TEAM-scoped reviewer does not join the organization-wide corrections room', async () => {
    const w = await world();
    // `correction.updated` ({ correctionRequestId, employeeId, status }) is broadcast to this
    // room for EVERY request of the organization — including employees outside the team.
    const joined = roomsForPrincipal(await principalFor(w.manager.user.id));
    expect(joined).not.toContain(rooms.correctionsReview(w.org.organization.id));
  });
});
