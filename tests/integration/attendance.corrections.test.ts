import { describe, expect, it } from 'vitest';
import {
  attendanceDayDetailSchema,
  correctionRequestSchema,
} from '../../src/modules/attendance/attendance.schema';
import { loginAs, type ApiClient, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import { createOrganization, createSite, createUser, createUserWithRole } from '../helpers/factories';
import {
  act,
  at,
  createShift,
  createWorker,
  dayOf,
  recordSession,
  setClock,
  useControlledClock,
} from '../helpers/factories.workforce';

useControlledClock();

const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error;
const dataOf = <T>(response: { body: unknown }) => (response.body as { data: T }).data;
const iso = (local: string) => at(local).toISOString();
const CORRECTIONS = '/api/v1/attendance/corrections';
const ADJUSTMENTS = '/api/v1/attendance/adjustments';

/**
 * Wednesday 2026-12-02 12:00 (Asia/Kolkata) is "now". The employee worked Monday 09:00–18:00
 * with a REST break 13:00–13:30, reports to a manager, and an admin exists.
 */
async function setup() {
  const org = await createOrganization({ timezone: 'Asia/Kolkata' });
  const site = await createSite(org.organization.id);
  const shift = await createShift(org.organization.id, {
    breakPolicy: { paidBreakTypes: [], paidBreakMinutesCap: null },
  });
  const manager = await createWorker(org, { role: 'MANAGER', site, shift, lastName: 'Manager' });
  const worker = await createWorker(org, { site, shift, managerId: manager.employee.id, lastName: 'Worker' });
  const admin = await createUserWithRole(org, 'ADMIN');

  const mondayId = await recordSession(worker.employee, at('2026-11-30 09:00'), at('2026-11-30 18:00'), [
    { type: 'REST', start: at('2026-11-30 13:00'), end: at('2026-11-30 13:30') },
  ]);
  const session = await prisma.workSession.findFirstOrThrow({
    where: { attendanceDayId: mondayId },
    include: { breaks: true },
  });
  setClock('2026-12-02 12:00');

  return {
    org,
    site,
    shift,
    manager,
    worker,
    admin,
    mondayId,
    session,
    breakId: session.breaks[0]!.id,
    workerClient: await loginAs(worker.user),
    managerClient: await loginAs(manager.user),
    adminClient: await loginAs(admin),
  };
}

const request = (
  client: ApiClient,
  localWorkDate: string,
  change: object,
  reason = 'Forgot to record this',
) => client.post(CORRECTIONS, { localWorkDate, change, reason });

describe('correction requests', () => {
  it('an employee requests a correction; a manager in scope approves; the change is applied and fully audited', async () => {
    const { org, worker, manager, mondayId, session, workerClient, managerClient } = await setup();

    const created = await request(workerClient, '2026-11-30', {
      type: 'EDIT_SESSION',
      workSessionId: session.id,
      endedAt: iso('2026-11-30 19:30'),
    }).expect(201);
    const pending = correctionRequestSchema.parse(dataOf(created));
    expect(pending).toMatchObject({
      employeeId: worker.employee.id,
      attendanceDayId: mondayId,
      localWorkDate: '2026-11-30',
      type: 'EDIT_SESSION',
      status: 'PENDING',
      reason: 'Forgot to record this',
      requestedBy: { id: worker.user.id },
      reviewedBy: null,
      reviewedAt: null,
      requestedChange: { type: 'EDIT_SESSION', workSessionId: session.id, endedAt: iso('2026-11-30 19:30') },
    });
    // Nothing changed yet.
    expect(await dayOf(mondayId)).toMatchObject({ grossWorkSeconds: 9 * 3600, hasAdjustments: false });

    const approved = await managerClient
      .post(`${CORRECTIONS}/${pending.id}/approve`, { note: 'Confirmed with the guard room' })
      .expect(200);
    expect(correctionRequestSchema.parse(dataOf(approved))).toMatchObject({
      status: 'APPROVED',
      reviewedBy: { id: manager.user.id },
      reviewNote: 'Confirmed with the guard room',
    });

    const day = await dayOf(mondayId);
    expect(day).toMatchObject({
      grossWorkSeconds: 10.5 * 3600,
      breakSeconds: 1800,
      netWorkSeconds: 10.5 * 3600 - 1800,
      hasAdjustments: true,
    });
    expect(day.lastCheckOutAt?.toISOString()).toBe(iso('2026-11-30 19:30'));

    // Event history is preserved and extended — never rewritten.
    const events = await prisma.attendanceEvent.findMany({
      where: { employeeId: worker.employee.id },
      orderBy: { receivedAt: 'asc' },
    });
    expect(events.map((event) => event.eventType)).toEqual([
      'CHECK_IN',
      'BREAK_START',
      'BREAK_END',
      'CHECK_OUT',
      'ADMIN_ADJUSTMENT',
    ]);
    const original = events.find((event) => event.eventType === 'CHECK_OUT')!;
    expect(original.occurredAt.toISOString()).toBe(iso('2026-11-30 18:00')); // the original check-out event is untouched
    const adjustment = events[4]!;
    expect(adjustment).toMatchObject({
      source: 'ADMIN_MANUAL',
      actorUserId: manager.user.id,
      correctionRequestId: pending.id,
      attendanceDayId: mondayId,
      workSessionId: session.id,
      note: 'Forgot to record this',
    });
    expect(adjustment.metadata).toMatchObject({
      type: 'EDIT_SESSION',
      reason: 'Forgot to record this',
      correctionRequestId: pending.id,
      before: { workSessionId: session.id, endedAt: iso('2026-11-30 18:00'), localWorkDate: '2026-11-30' },
      after: { workSessionId: session.id, endedAt: iso('2026-11-30 19:30') },
    });

    const audit = await auditRows(org.organization.id);
    expect(audit.map((row) => row.action)).toEqual([
      'correction.requested',
      'attendance.adjusted',
      'correction.approved',
    ]);
    expect(audit[0]).toMatchObject({ actorUserId: worker.user.id, entityId: pending.id });
    expect(audit[1]).toMatchObject({
      actorUserId: manager.user.id,
      entityType: 'attendance_day',
      entityId: mondayId,
    });
    expect(audit[1]!.metadata).toMatchObject({
      type: 'EDIT_SESSION',
      before: { endedAt: iso('2026-11-30 18:00') },
    });
    expect(audit.every((row) => row.requestId?.startsWith('req_'))).toBe(true);

    // The detail view shows sessions, raw events and the correction.
    const detail = attendanceDayDetailSchema.parse(
      dataOf(await workerClient.get(`/api/v1/attendance/${mondayId}`).expect(200)),
    );
    expect(detail.events.map((event) => event.eventType)).toContain('ADMIN_ADJUSTMENT');
    expect(detail.events.at(-1)?.actor).toMatchObject({ id: manager.user.id });
    expect(detail.corrections).toMatchObject([{ id: pending.id, status: 'APPROVED' }]);
    expect(detail.sessions).toMatchObject([
      { id: session.id, durationSeconds: 10.5 * 3600, breaks: [{ durationSeconds: 1800 }] },
    ]);
  });

  it('the append-only trigger is intact after corrections: events cannot be updated or deleted', async () => {
    const { worker, session, workerClient, managerClient } = await setup();
    const pending = dataOf<{ id: string }>(
      await request(workerClient, '2026-11-30', { type: 'VOID_SESSION', workSessionId: session.id }).expect(
        201,
      ),
    );
    await managerClient.post(`${CORRECTIONS}/${pending.id}/approve`, {}).expect(200);

    await expect(
      prisma.attendanceEvent.updateMany({
        where: { employeeId: worker.employee.id },
        data: { note: 'tampered' },
      }),
    ).rejects.toThrow(/append-only/);
    await expect(
      prisma.attendanceEvent.deleteMany({ where: { employeeId: worker.employee.id } }),
    ).rejects.toThrow(/append-only/);
    expect(await prisma.attendanceEvent.count({ where: { employeeId: worker.employee.id } })).toBe(5);
  });

  it('ADD_SESSION creates the day when none exists, with the shift of that date', async () => {
    const { worker, shift, workerClient, managerClient } = await setup();
    const created = await request(workerClient, '2026-12-01', {
      type: 'ADD_SESSION',
      startedAt: iso('2026-12-01 09:20'),
      endedAt: iso('2026-12-01 17:00'),
    }).expect(201);
    const pending = dataOf<{ id: string; attendanceDayId: string | null }>(created);
    expect(pending.attendanceDayId).toBeNull();
    expect(await prisma.attendanceDay.count({ where: { employeeId: worker.employee.id } })).toBe(1);

    const approved = dataOf<{ attendanceDayId: string }>(
      await managerClient.post(`${CORRECTIONS}/${pending.id}/approve`, {}).expect(200),
    );
    const day = await dayOf(approved.attendanceDayId);
    expect(day.localWorkDate.toISOString().slice(0, 10)).toBe('2026-12-01');
    expect(day).toMatchObject({
      shiftId: shift.id,
      status: 'COMPLETED',
      grossWorkSeconds: (7 * 60 + 40) * 60,
      isLate: true,
      lateMinutes: 20,
      hasAdjustments: true,
    });
    const session = await prisma.workSession.findFirstOrThrow({ where: { attendanceDayId: day.id } });
    expect(session.source).toBe('ADMIN_MANUAL');
  });

  it('VOID_SESSION keeps the session row but removes it from the totals', async () => {
    const { mondayId, session, workerClient, managerClient } = await setup();
    const pending = dataOf<{ id: string }>(
      await request(
        workerClient,
        '2026-11-30',
        { type: 'VOID_SESSION', workSessionId: session.id },
        'Checked in by mistake',
      ).expect(201),
    );
    await managerClient.post(`${CORRECTIONS}/${pending.id}/approve`, {}).expect(200);

    const voided = await prisma.workSession.findUniqueOrThrow({ where: { id: session.id } });
    expect(voided.voidedAt).not.toBeNull();
    expect(await dayOf(mondayId)).toMatchObject({
      grossWorkSeconds: 0,
      breakSeconds: 0,
      netWorkSeconds: 0,
      firstCheckInAt: null,
      lastCheckOutAt: null,
      isLate: false,
      hasAdjustments: true,
    });
    // A voided session cannot be changed again.
    const again = await request(workerClient, '2026-11-30', {
      type: 'VOID_SESSION',
      workSessionId: session.id,
    }).expect(422);
    expect(errorOf(again).details[0]).toMatchObject({ path: 'change.workSessionId' });
  });

  it('EDIT_BREAK changes the break and the deduction', async () => {
    const { mondayId, breakId, workerClient, managerClient } = await setup();
    const pending = dataOf<{ id: string }>(
      await request(workerClient, '2026-11-30', {
        type: 'EDIT_BREAK',
        breakId,
        endedAt: iso('2026-11-30 13:10'),
      }).expect(201),
    );
    await managerClient.post(`${CORRECTIONS}/${pending.id}/approve`, {}).expect(200);
    expect(await dayOf(mondayId)).toMatchObject({
      breakSeconds: 600,
      deductedBreakSeconds: 600,
      netWorkSeconds: 9 * 3600 - 600,
    });
    const event = await prisma.attendanceEvent.findFirstOrThrow({ where: { eventType: 'ADMIN_ADJUSTMENT' } });
    expect(event.metadata).toMatchObject({
      type: 'EDIT_BREAK',
      before: { breakId, endedAt: iso('2026-11-30 13:30') },
      after: { breakId, endedAt: iso('2026-11-30 13:10') },
    });
  });

  it('rejecting needs a note and changes nothing; cancelling is for the owner while pending', async () => {
    const { org, mondayId, session, workerClient, managerClient, manager } = await setup();
    const change = { type: 'EDIT_SESSION', workSessionId: session.id, endedAt: iso('2026-11-30 20:00') };
    const first = dataOf<{ id: string }>(await request(workerClient, '2026-11-30', change).expect(201));

    expect(
      errorOf(await managerClient.post(`${CORRECTIONS}/${first.id}/reject`, {}).expect(400)).details[0],
    ).toMatchObject({ path: 'note' });
    const rejected = await managerClient
      .post(`${CORRECTIONS}/${first.id}/reject`, { note: 'CCTV log shows 18:00' })
      .expect(200);
    expect(dataOf(rejected)).toMatchObject({
      status: 'REJECTED',
      reviewNote: 'CCTV log shows 18:00',
      reviewedBy: { id: manager.user.id },
    });
    expect(await dayOf(mondayId)).toMatchObject({ grossWorkSeconds: 9 * 3600, hasAdjustments: false });
    expect(await prisma.attendanceEvent.count({ where: { eventType: 'ADMIN_ADJUSTMENT' } })).toBe(0);

    // Decided requests cannot be decided or cancelled again (409).
    for (const path of ['approve', 'reject', 'cancel']) {
      const client = path === 'cancel' ? workerClient : managerClient;
      const response = await client.post(`${CORRECTIONS}/${first.id}/${path}`, { note: 'again' });
      expect(response.status, path).toBe(path === 'cancel' ? 409 : 409);
      expect(errorOf(response).code).toBe('CONFLICT');
    }

    const second = dataOf<{ id: string }>(await request(workerClient, '2026-11-30', change).expect(201));
    // A reviewer cannot cancel someone else's request; the owner can.
    expect(errorOf(await managerClient.post(`${CORRECTIONS}/${second.id}/cancel`).expect(403)).code).toBe(
      'FORBIDDEN',
    );
    expect(dataOf(await workerClient.post(`${CORRECTIONS}/${second.id}/cancel`).expect(200))).toMatchObject({
      status: 'CANCELLED',
    });
    expect(
      errorOf(await managerClient.post(`${CORRECTIONS}/${second.id}/approve`, {}).expect(409)).message,
    ).toBe('This correction request is already cancelled');
    expect((await auditRows(org.organization.id)).map((row) => row.action)).toEqual([
      'correction.requested',
      'correction.rejected',
      'correction.requested',
      'correction.cancelled',
    ]);
  });

  it('concurrent approve and reject: exactly one wins', async () => {
    const { session, workerClient, managerClient, adminClient, mondayId } = await setup();
    for (let round = 0; round < 3; round += 1) {
      const pending = dataOf<{ id: string }>(
        await request(workerClient, '2026-11-30', {
          type: 'EDIT_SESSION',
          workSessionId: session.id,
          endedAt: iso(`2026-11-30 18:${10 + round}`),
        }).expect(201),
      );
      const [approve, reject] = await Promise.all([
        managerClient.post(`${CORRECTIONS}/${pending.id}/approve`, {}),
        adminClient.post(`${CORRECTIONS}/${pending.id}/reject`, { note: 'No' }),
      ]);
      expect([approve.status, reject.status].sort()).toEqual([200, 409]);
      const final = await prisma.correctionRequest.findUniqueOrThrow({ where: { id: pending.id } });
      expect(final.status).toBe(approve.status === 200 ? 'APPROVED' : 'REJECTED');
      const adjustments = await prisma.attendanceEvent.count({ where: { correctionRequestId: pending.id } });
      expect(adjustments).toBe(approve.status === 200 ? 1 : 0);
    }
    expect((await dayOf(mondayId)).status).toBe('COMPLETED');
  });

  it('two simultaneous approvals apply the change once', async () => {
    const { session, workerClient, managerClient, adminClient } = await setup();
    const pending = dataOf<{ id: string }>(
      await request(workerClient, '2026-11-30', {
        type: 'EDIT_SESSION',
        workSessionId: session.id,
        endedAt: iso('2026-11-30 18:30'),
      }).expect(201),
    );
    const responses = await Promise.all([
      managerClient.post(`${CORRECTIONS}/${pending.id}/approve`, {}),
      adminClient.post(`${CORRECTIONS}/${pending.id}/approve`, {}),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(await prisma.attendanceEvent.count({ where: { correctionRequestId: pending.id } })).toBe(1);
  });
});

describe('who may review', () => {
  it('nobody reviews their own request (403), even with corrections:review over themselves', async () => {
    const { manager, managerClient, adminClient } = await setup();
    const dayId = await recordSession(manager.employee, at('2026-12-01 09:00'), at('2026-12-01 18:00'));
    const session = await prisma.workSession.findFirstOrThrow({ where: { attendanceDayId: dayId } });
    const own = dataOf<{ id: string }>(
      await request(managerClient, '2026-12-01', {
        type: 'EDIT_SESSION',
        workSessionId: session.id,
        endedAt: iso('2026-12-01 20:00'),
      }).expect(201),
    );

    for (const action of ['approve', 'reject']) {
      const response = await managerClient
        .post(`${CORRECTIONS}/${own.id}/${action}`, { note: 'Looks right to me' })
        .expect(403);
      expect(errorOf(response)).toMatchObject({
        code: 'FORBIDDEN',
        message: 'You cannot review your own correction request',
      });
    }
    // The manager's own request is not in their review queue, but it is in "mine".
    expect(
      dataOf<unknown[]>(await managerClient.get(`${CORRECTIONS}?scope=review`).expect(200)),
    ).toHaveLength(0);
    expect(dataOf<unknown[]>(await managerClient.get(`${CORRECTIONS}?scope=mine`).expect(200))).toHaveLength(
      1,
    );
    // Someone else in scope can decide it.
    await adminClient.post(`${CORRECTIONS}/${own.id}/approve`, {}).expect(200);
  });

  it('a reviewer whose scope does not include the employee gets 404', async () => {
    const { org, site, session, workerClient } = await setup();
    const pending = dataOf<{ id: string }>(
      await request(workerClient, '2026-11-30', { type: 'VOID_SESSION', workSessionId: session.id }).expect(
        201,
      ),
    );

    // Another manager: TEAM scope, but the worker is not on their team.
    const otherManager = await createWorker(org, { role: 'MANAGER', site });
    const outsider = await loginAs(otherManager.user);
    for (const [method, path, body] of [
      ['get', `${CORRECTIONS}/${pending.id}`, undefined],
      ['post', `${CORRECTIONS}/${pending.id}/approve`, {}],
      ['post', `${CORRECTIONS}/${pending.id}/reject`, { note: 'no' }],
      ['post', `${CORRECTIONS}/${pending.id}/cancel`, undefined],
    ] as const) {
      const response = method === 'get' ? await outsider.get(path) : await outsider.post(path, body);
      expect(response.status, path).toBe(404);
      expect(errorOf(response).code).toBe('NOT_FOUND');
    }
    expect(dataOf<unknown[]>(await outsider.get(`${CORRECTIONS}?scope=review`).expect(200))).toHaveLength(0);

    // A reviewer of ANOTHER site (site-limited ORGANIZATION grant) does not see it either.
    const otherSite = await createSite(org.organization.id);
    const siteAdmin = await loginAs(
      await createUser(org.organization.id, {
        grants: [{ roleId: org.roles.ADMIN.id, siteId: otherSite.id }],
      }),
    );
    expect((await siteAdmin.post(`${CORRECTIONS}/${pending.id}/approve`, {})).status).toBe(404);

    // Another tenant: 404 as well.
    const foreign = await createOrganization();
    const foreignAdmin = await loginAs(await createUserWithRole(foreign, 'SUPER_ADMIN'));
    expect((await foreignAdmin.get(`${CORRECTIONS}/${pending.id}`)).status).toBe(404);
    expect((await foreignAdmin.post(`${CORRECTIONS}/${pending.id}/approve`, {})).status).toBe(404);
    expect((await prisma.correctionRequest.findUniqueOrThrow({ where: { id: pending.id } })).status).toBe(
      'PENDING',
    );
  });

  it('an employee without corrections:review cannot review, and cannot see other people’s requests', async () => {
    const { org, site, session, workerClient } = await setup();
    const pending = dataOf<{ id: string }>(
      await request(workerClient, '2026-11-30', { type: 'VOID_SESSION', workSessionId: session.id }).expect(
        201,
      ),
    );
    const colleague = await loginAs((await createWorker(org, { site })).user);
    expect((await colleague.post(`${CORRECTIONS}/${pending.id}/approve`, {})).status).toBe(403);
    expect((await colleague.get(`${CORRECTIONS}/${pending.id}`)).status).toBe(404);
    expect((await colleague.get(`${CORRECTIONS}?scope=review`)).status).toBe(403);
    expect(dataOf<unknown[]>(await colleague.get(CORRECTIONS).expect(200))).toHaveLength(0);
  });

  it('lists the review queue with filters', async () => {
    const { worker, session, workerClient, managerClient } = await setup();
    const a = dataOf<{ id: string }>(
      await request(workerClient, '2026-11-30', { type: 'VOID_SESSION', workSessionId: session.id }).expect(
        201,
      ),
    );
    const b = dataOf<{ id: string }>(
      await request(workerClient, '2026-12-01', {
        type: 'ADD_SESSION',
        startedAt: iso('2026-12-01 09:00'),
        endedAt: iso('2026-12-01 17:00'),
      }).expect(201),
    );
    await managerClient.post(`${CORRECTIONS}/${a.id}/reject`, { note: 'no' }).expect(200);

    const ids = async (query: string) =>
      dataOf<Array<{ id: string }>>(
        await managerClient.get(`${CORRECTIONS}?scope=review&${query}`).expect(200),
      ).map((row) => row.id);
    expect((await ids('')).sort()).toEqual([a.id, b.id].sort());
    expect(await ids('status=PENDING')).toEqual([b.id]);
    expect(await ids('status=REJECTED')).toEqual([a.id]);
    expect(await ids('from=2026-12-01&to=2026-12-01')).toEqual([b.id]);
    expect(await ids(`employeeId=${worker.employee.id}&status=PENDING`)).toEqual([b.id]);
    expect(await ids('employeeId=6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11')).toEqual([]);
  });
});

describe('validation rules (same for requests and adjustments)', () => {
  it('rejects times in the future (422)', async () => {
    const { session, workerClient } = await setup(); // now = 2026-12-02 12:00
    const future = await request(workerClient, '2026-12-02', {
      type: 'ADD_SESSION',
      startedAt: iso('2026-12-02 09:00'),
      endedAt: iso('2026-12-02 13:00'),
    }).expect(422);
    expect(errorOf(future)).toMatchObject({
      code: 'UNPROCESSABLE',
      details: [{ path: 'change.endedAt', message: 'End time must not be in the future' }],
    });
    const edit = await request(workerClient, '2026-11-30', {
      type: 'EDIT_SESSION',
      workSessionId: session.id,
      endedAt: iso('2026-12-03 09:00'),
    });
    expect(edit.status).toBe(422);
    expect(
      (
        await request(workerClient, '2026-12-03', {
          type: 'ADD_SESSION',
          startedAt: iso('2026-12-01 09:00'),
          endedAt: iso('2026-12-01 10:00'),
        })
      ).status,
    ).toBe(400);
  });

  it('rejects end <= start (400 for a self-contained change, 422 against stored times)', async () => {
    const { session, workerClient } = await setup();
    const add = await request(workerClient, '2026-12-01', {
      type: 'ADD_SESSION',
      startedAt: iso('2026-12-01 17:00'),
      endedAt: iso('2026-12-01 09:00'),
    }).expect(400);
    expect(errorOf(add).details[0]).toMatchObject({
      path: 'change.endedAt',
      message: 'End time must be after the start time',
    });

    // New end before the STORED start (09:00).
    const edit = await request(workerClient, '2026-11-30', {
      type: 'EDIT_SESSION',
      workSessionId: session.id,
      endedAt: iso('2026-11-30 08:00'),
    }).expect(422);
    expect(errorOf(edit).details.map((detail) => detail.message)).toContain(
      'End time must be after the start time',
    );
  });

  it('rejects sessions longer than 24 hours (422)', async () => {
    const { workerClient } = await setup();
    const response = await request(workerClient, '2026-12-01', {
      type: 'ADD_SESSION',
      startedAt: iso('2026-12-01 00:00'),
      endedAt: iso('2026-12-02 00:01'),
    }).expect(422);
    expect(errorOf(response).details[0]).toMatchObject({
      message: 'A work session cannot be longer than 24 hours',
    });
    // Exactly 24 hours is allowed.
    await request(workerClient, '2026-12-01', {
      type: 'ADD_SESSION',
      startedAt: iso('2026-12-01 00:00'),
      endedAt: iso('2026-12-02 00:00'),
    }).expect(201);
  });

  it('rejects overlap with another non-voided session (409), but not with a voided one', async () => {
    const { worker, session, workerClient, adminClient } = await setup();
    const overlapping = {
      type: 'ADD_SESSION',
      startedAt: iso('2026-11-30 17:00'),
      endedAt: iso('2026-11-30 21:00'),
    };
    const conflict = await request(workerClient, '2026-11-30', overlapping).expect(409);
    expect(errorOf(conflict)).toMatchObject({
      code: 'CONFLICT',
      details: [
        {
          path: 'change.startedAt',
          message: 'The session would overlap another work session of this employee',
        },
      ],
    });
    // Touching intervals do not overlap.
    await request(workerClient, '2026-11-30', {
      type: 'ADD_SESSION',
      startedAt: iso('2026-11-30 18:00'),
      endedAt: iso('2026-11-30 21:00'),
    }).expect(201);

    await adminClient
      .post(ADJUSTMENTS, {
        employeeId: worker.employee.id,
        change: { type: 'VOID_SESSION', workSessionId: session.id },
        reason: 'Duplicate entry',
      })
      .expect(201);
    await request(workerClient, '2026-11-30', overlapping).expect(201);
  });

  it('an open session blocks everything after its start', async () => {
    const { worker, workerClient } = await setup();
    await recordSession(worker.employee, at('2026-12-02 09:00'), null); // still working now
    const response = await request(workerClient, '2026-12-02', {
      type: 'ADD_SESSION',
      startedAt: iso('2026-12-02 10:00'),
      endedAt: iso('2026-12-02 11:00'),
    }).expect(409);
    expect(errorOf(response).code).toBe('CONFLICT');
  });

  it('a break must stay inside its session (422) — for break edits and for session edits', async () => {
    const { session, breakId, workerClient } = await setup();
    const outside = await request(workerClient, '2026-11-30', {
      type: 'EDIT_BREAK',
      breakId,
      endedAt: iso('2026-11-30 18:30'),
    }).expect(422);
    expect(errorOf(outside).details[0]).toMatchObject({
      message: 'The break must stay inside its work session',
    });
    const before = await request(workerClient, '2026-11-30', {
      type: 'EDIT_BREAK',
      breakId,
      startedAt: iso('2026-11-30 08:30'),
    }).expect(422);
    expect(errorOf(before).code).toBe('UNPROCESSABLE');

    // Shrinking the session so that the 13:00–13:30 break falls outside is refused as well.
    const shrink = await request(workerClient, '2026-11-30', {
      type: 'EDIT_SESSION',
      workSessionId: session.id,
      endedAt: iso('2026-11-30 13:15'),
    }).expect(422);
    expect(errorOf(shrink).details[0]).toMatchObject({
      message: 'A break would fall outside the work session; adjust the break first',
    });
  });

  it('unknown, foreign or mismatching references are 422; malformed bodies are 400', async () => {
    const { org, site, mondayId, session, workerClient } = await setup();
    const other = await createWorker(org, { site });
    const otherDay = await recordSession(other.employee, at('2026-12-01 09:00'), at('2026-12-01 17:00'));
    const otherSession = await prisma.workSession.findFirstOrThrow({ where: { attendanceDayId: otherDay } });

    // Someone else's session.
    const foreign = await request(workerClient, '2026-12-01', {
      type: 'VOID_SESSION',
      workSessionId: otherSession.id,
    }).expect(422);
    expect(errorOf(foreign).details[0]).toMatchObject({ path: 'change.workSessionId' });
    expect(
      (
        await request(workerClient, '2026-11-30', {
          type: 'EDIT_BREAK',
          breakId: session.id,
          endedAt: iso('2026-11-30 13:10'),
        })
      ).status,
    ).toBe(422);
    // The session belongs to another work date than the one named in the request.
    const mismatch = await request(workerClient, '2026-12-01', {
      type: 'VOID_SESSION',
      workSessionId: session.id,
    }).expect(422);
    expect(errorOf(mismatch).details[0]).toMatchObject({
      path: 'localWorkDate',
      message: 'The change refers to work date 2026-11-30',
    });

    for (const body of [
      {
        localWorkDate: '2026-11-30',
        change: { type: 'EDIT_SESSION', workSessionId: session.id },
        reason: 'No fields given',
      },
      {
        localWorkDate: '2026-11-30',
        change: { type: 'DELETE_SESSION', workSessionId: session.id },
        reason: 'Unknown type',
      },
      {
        localWorkDate: '2026-11-30',
        change: { type: 'VOID_SESSION', workSessionId: session.id },
        reason: 'shrt',
      },
      {
        localWorkDate: '2026-11-30',
        change: { type: 'VOID_SESSION', workSessionId: session.id },
        reason: 'x'.repeat(501),
      },
      {
        localWorkDate: '30/11/2026',
        change: { type: 'VOID_SESSION', workSessionId: session.id },
        reason: 'Bad date format',
      },
      {
        localWorkDate: '2026-11-30',
        change: { type: 'VOID_SESSION', workSessionId: session.id, extra: 1 },
        reason: 'Unknown key',
      },
      {
        localWorkDate: '2026-11-30',
        change: { type: 'ADD_SESSION', startedAt: 'nine', endedAt: 'five' },
        reason: 'Bad timestamps',
      },
    ]) {
      const response = await workerClient.post(CORRECTIONS, body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect(await prisma.correctionRequest.count()).toBe(0);
    expect((await dayOf(mondayId)).hasAdjustments).toBe(false);
  });

  it('an approval is re-validated against the current data and leaves the request pending when it fails', async () => {
    const { worker, workerClient, managerClient, adminClient } = await setup();
    const pending = dataOf<{ id: string }>(
      await request(workerClient, '2026-12-01', {
        type: 'ADD_SESSION',
        startedAt: iso('2026-12-01 09:00'),
        endedAt: iso('2026-12-01 17:00'),
      }).expect(201),
    );
    // Meanwhile an admin records an overlapping session.
    await adminClient
      .post(ADJUSTMENTS, {
        employeeId: worker.employee.id,
        change: { type: 'ADD_SESSION', startedAt: iso('2026-12-01 08:00'), endedAt: iso('2026-12-01 12:00') },
        reason: 'Entered from paper log',
      })
      .expect(201);

    const response = await managerClient.post(`${CORRECTIONS}/${pending.id}/approve`, {}).expect(409);
    expect(errorOf(response).code).toBe('CONFLICT');
    const row = await prisma.correctionRequest.findUniqueOrThrow({ where: { id: pending.id } });
    expect(row).toMatchObject({ status: 'PENDING', reviewedById: null, reviewedAt: null });
    expect(
      await prisma.workSession.count({ where: { employeeId: worker.employee.id, voidedAt: null } }),
    ).toBe(2);
  });
});

describe('admin adjustments', () => {
  const adjust = (
    client: ApiClient,
    employeeId: string,
    change: object,
    reason = 'Corrected from the gate log',
  ) => client.post(ADJUSTMENTS, { employeeId, change, reason });

  it('applies immediately, returns the day detail, and is audited with before/after', async () => {
    const { org, admin, worker, mondayId, session, adminClient } = await setup();
    const response = await adjust(adminClient, worker.employee.id, {
      type: 'EDIT_SESSION',
      workSessionId: session.id,
      startedAt: iso('2026-11-30 09:30'),
    }).expect(201);
    const detail = attendanceDayDetailSchema.parse(dataOf(response));
    expect(detail).toMatchObject({
      id: mondayId,
      hasAdjustments: true,
      isLate: true,
      lateMinutes: 30,
      grossWorkSeconds: 8.5 * 3600,
      firstCheckInAt: iso('2026-11-30 09:30'),
    });
    expect(detail.events.at(-1)).toMatchObject({
      eventType: 'ADMIN_ADJUSTMENT',
      source: 'ADMIN_MANUAL',
      occurredAt: iso('2026-11-30 09:30'), // the corrected time
      receivedAt: iso('2026-12-02 12:00'), // when it was entered
      actor: { id: admin.id },
      note: 'Corrected from the gate log',
      metadata: {
        type: 'EDIT_SESSION',
        reason: 'Corrected from the gate log',
        before: { startedAt: iso('2026-11-30 09:00') },
      },
    });
    const [audit] = await auditRows(org.organization.id, 'attendance.adjusted');
    expect(audit).toMatchObject({ actorUserId: admin.id, entityId: mondayId });
    expect(audit!.metadata).toMatchObject({ employeeId: worker.employee.id, affectedDayIds: [mondayId] });
  });

  it('moving a session to another work date recalculates BOTH days', async () => {
    const { worker, mondayId, session, adminClient } = await setup();
    // The session really happened on Tuesday: move 09:00–18:00 from Monday to Tuesday.
    const response = await adjust(adminClient, worker.employee.id, {
      type: 'EDIT_SESSION',
      workSessionId: session.id,
      startedAt: iso('2026-12-01 09:00'),
      endedAt: iso('2026-12-01 18:00'),
    });
    // The 13:00–13:30 Monday break would fall outside → the admin has to move the break first.
    expect(response.status).toBe(422);

    // Use a session without breaks instead.
    await adjust(adminClient, worker.employee.id, { type: 'VOID_SESSION', workSessionId: session.id }).expect(
      201,
    );
    const added = attendanceDayDetailSchema.parse(
      dataOf(
        await adjust(adminClient, worker.employee.id, {
          type: 'ADD_SESSION',
          startedAt: iso('2026-11-30 10:00'),
          endedAt: iso('2026-11-30 16:00'),
        }).expect(201),
      ),
    );
    expect(added).toMatchObject({ id: mondayId, grossWorkSeconds: 6 * 3600 });
    const newSession = added.sessions.find((item) => item.voidedAt === null)!;

    setClock('2026-12-02 12:05');
    const moved = attendanceDayDetailSchema.parse(
      dataOf(
        await adjust(adminClient, worker.employee.id, {
          type: 'EDIT_SESSION',
          workSessionId: newSession.id,
          startedAt: iso('2026-12-01 10:00'),
          endedAt: iso('2026-12-01 16:00'),
        }).expect(201),
      ),
    );
    expect(moved.id).not.toBe(mondayId);
    expect(moved).toMatchObject({
      localWorkDate: '2026-12-01',
      grossWorkSeconds: 6 * 3600,
      isLate: true,
      hasAdjustments: true,
    });
    // The moved session brings its history along: the detail of the new day shows the adjustment events.
    expect(moved.events.map((event) => event.eventType)).toEqual(['ADMIN_ADJUSTMENT', 'ADMIN_ADJUSTMENT']);

    expect(await dayOf(mondayId)).toMatchObject({
      grossWorkSeconds: 0,
      netWorkSeconds: 0,
      firstCheckInAt: null,
      hasAdjustments: true,
    });
    const event = await prisma.attendanceEvent.findFirstOrThrow({
      where: { workSessionId: newSession.id },
      orderBy: { receivedAt: 'desc' },
    });
    expect(event.metadata).toMatchObject({
      before: { localWorkDate: '2026-11-30' },
      after: { localWorkDate: '2026-12-01' },
    });
    expect(event.attendanceDayId).toBe(moved.id);
  });

  it('an adjustment clears the review flag of the day (a human reviewed it)', async () => {
    const { worker, adminClient } = await setup();
    const client = await loginAs(worker.user);
    setClock('2026-12-01 09:00');
    await act(client, 'check-in', { clientTime: '2026-12-01T01:00:00.000Z' }).expect(201);
    setClock('2026-12-01 18:00');
    const flagged = dataOf<{ day: { id: string; flaggedForReview: boolean } }>(
      await act(client, 'check-out').expect(200),
    );
    expect(flagged.day.flaggedForReview).toBe(true);
    setClock('2026-12-02 12:00');

    const session = await prisma.workSession.findFirstOrThrow({ where: { attendanceDayId: flagged.day.id } });
    const detail = dataOf<{ flaggedForReview: boolean; flagReason: string | null }>(
      await adjust(adminClient, worker.employee.id, {
        type: 'EDIT_SESSION',
        workSessionId: session.id,
        endedAt: iso('2026-12-01 18:05'),
      }).expect(201),
    );
    expect(detail).toMatchObject({ flaggedForReview: false, flagReason: null });
  });

  it('closing a forgotten open session through an adjustment also closes its open break', async () => {
    const { worker, adminClient } = await setup();
    const dayId = await recordSession(worker.employee, at('2026-12-01 09:00'), null, [
      { start: at('2026-12-01 13:00'), end: null },
    ]);
    const session = await prisma.workSession.findFirstOrThrow({ where: { attendanceDayId: dayId } });

    const detail = attendanceDayDetailSchema.parse(
      dataOf(
        await adjust(adminClient, worker.employee.id, {
          type: 'EDIT_SESSION',
          workSessionId: session.id,
          endedAt: iso('2026-12-01 17:00'),
        }).expect(201),
      ),
    );
    expect(detail).toMatchObject({ status: 'COMPLETED', grossWorkSeconds: 8 * 3600, breakSeconds: 4 * 3600 });
    expect(detail.sessions[0]!.breaks[0]).toMatchObject({ endedAt: iso('2026-12-01 17:00') });
    expect(await prisma.break.count({ where: { endedAt: null } })).toBe(0);
  });

  it('is limited to the caller’s scope: body ids outside it are 422, and never one’s own attendance', async () => {
    const { org, site, worker, session, manager, managerClient } = await setup();
    const change = { type: 'VOID_SESSION', workSessionId: session.id };

    // MANAGER has no attendance:manage at all.
    expect((await adjust(managerClient, worker.employee.id, change)).status).toBe(403);

    // A site-limited admin of another site: the employee is outside their scope.
    const otherSite = await createSite(org.organization.id);
    const siteAdmin = await loginAs(
      await createUser(org.organization.id, {
        grants: [{ roleId: org.roles.ADMIN.id, siteId: otherSite.id }],
      }),
    );
    const outOfScope = await adjust(siteAdmin, worker.employee.id, change).expect(422);
    expect(errorOf(outOfScope).details).toEqual([{ path: 'employeeId', message: 'Employee not found' }]);

    // Another tenant.
    const foreignAdmin = await loginAs(await createUserWithRole(await createOrganization(), 'SUPER_ADMIN'));
    expect((await adjust(foreignAdmin, worker.employee.id, change)).status).toBe(422);

    // A session id of a different employee than the one named.
    const colleague = await createWorker(org, { site });
    const admin = await loginAs(await createUserWithRole(org, 'ADMIN'));
    expect((await adjust(admin, colleague.employee.id, change)).status).toBe(422);

    // An admin who is an employee cannot adjust their own attendance.
    const adminWorker = await createWorker(org, { role: 'ADMIN', site });
    const ownDay = await recordSession(adminWorker.employee, at('2026-12-01 09:00'), at('2026-12-01 17:00'));
    const ownSession = await prisma.workSession.findFirstOrThrow({ where: { attendanceDayId: ownDay } });
    const self = await adjust(await loginAs(adminWorker.user), adminWorker.employee.id, {
      type: 'VOID_SESSION',
      workSessionId: ownSession.id,
    });
    expect(self.status).toBe(403);

    expect(manager.employee.id).toBeTruthy();
    expect(await prisma.workSession.count({ where: { voidedAt: { not: null } } })).toBe(0);
  });
});
