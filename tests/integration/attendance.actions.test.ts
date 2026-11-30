import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { attendanceTodaySchema } from '../../src/modules/attendance/attendance.schema';
import { loginAs, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import { createOrganization, createSite, createUserWithRole } from '../helpers/factories';
import {
  act,
  assignShift,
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
const todayOf = (response: { body: unknown }) =>
  attendanceTodaySchema.parse((response.body as { data: unknown }).data);

/** Monday 2026-11-30 in Asia/Kolkata (UTC+05:30, no DST). */
async function setup(options: { shift?: Parameters<typeof createShift>[1] | null } = {}) {
  const org = await createOrganization({ timezone: 'Asia/Kolkata' });
  const site = await createSite(org.organization.id, { name: 'Head Office' });
  const shift =
    options.shift === null
      ? null
      : await createShift(org.organization.id, {
          name: 'Day',
          startLocalTime: '09:00',
          endLocalTime: '18:00',
          workDays: [1, 2, 3, 4, 5],
          lateGraceMinutes: 10,
          breakPolicy: { paidBreakTypes: ['REST'], paidBreakMinutesCap: 30 },
          ...options.shift,
        });
  const worker = await createWorker(org, { site, shift });
  const client = await loginAs(worker.user);
  return { org, site, shift, ...worker, client };
}

describe('happy path', () => {
  it('check-in → break → check-out produces sessions, events and correct totals', async () => {
    const { org, employee, user, client, shift, site } = await setup();

    setClock('2026-11-30 08:55');
    const before = todayOf(await client.get('/api/v1/attendance/me/today').expect(200));
    expect(before).toMatchObject({
      state: 'NOT_STARTED',
      timezone: 'Asia/Kolkata',
      localDate: '2026-11-30',
      day: null,
      openSession: null,
      openBreak: null,
      allowedActions: ['CHECK_IN'],
      shift: { id: shift!.id, startLocalTime: '09:00', endLocalTime: '18:00', lateGraceMinutes: 10 },
    });
    expect(before.serverTime).toBe('2026-11-30T03:25:00.000Z');

    const checkIn = await act(client, 'check-in', { note: 'Front gate' }).expect(201);
    const working = todayOf(checkIn);
    expect(working).toMatchObject({ state: 'WORKING', allowedActions: ['CHECK_OUT', 'BREAK_START'] });
    expect(working.openSession).toMatchObject({
      startedAt: '2026-11-30T03:25:00.000Z',
      endedAt: null,
      source: 'EMPLOYEE_MANUAL',
      siteId: site.id,
    });
    expect(working.day).toMatchObject({
      status: 'IN_PROGRESS',
      isLate: false,
      lateMinutes: 0,
      netWorkSeconds: 0,
    });

    // One hour later the live totals include the running session; stored totals do not.
    setClock('2026-11-30 09:55');
    const live = todayOf(await client.get('/api/v1/attendance/me/today').expect(200));
    expect(live).toMatchObject({ liveGrossWorkSeconds: 3600, liveBreakSeconds: 0, liveNetWorkSeconds: 3600 });
    expect(live.day?.grossWorkSeconds).toBe(0);

    setClock('2026-11-30 13:00');
    const onBreak = todayOf(await act(client, 'breaks/start', { breakType: 'MEAL' }).expect(201));
    expect(onBreak).toMatchObject({ state: 'ON_BREAK', allowedActions: ['CHECK_OUT', 'BREAK_END'] });
    expect(onBreak.openBreak).toMatchObject({
      breakType: 'MEAL',
      startedAt: '2026-11-30T07:30:00.000Z',
      endedAt: null,
    });

    setClock('2026-11-30 13:20');
    // 20 minutes into an unpaid MEAL break: live break time counts and is deducted.
    expect(todayOf(await client.get('/api/v1/attendance/me/today').expect(200))).toMatchObject({
      liveBreakSeconds: 1200,
      liveNetWorkSeconds: (4 * 60 + 25) * 60 - 1200,
    });
    setClock('2026-11-30 13:45');
    expect(todayOf(await act(client, 'breaks/end').expect(200)).state).toBe('WORKING');

    setClock('2026-11-30 18:05');
    const done = todayOf(await act(client, 'check-out').expect(200));
    expect(done).toMatchObject({
      state: 'COMPLETED',
      allowedActions: ['CHECK_IN'],
      openSession: null,
      openBreak: null,
    });
    const gross = (9 * 60 + 10) * 60; // 08:55 → 18:05
    expect(done.day).toMatchObject({
      status: 'COMPLETED',
      localWorkDate: '2026-11-30',
      firstCheckInAt: '2026-11-30T03:25:00.000Z',
      lastCheckOutAt: '2026-11-30T12:35:00.000Z',
      grossWorkSeconds: gross,
      breakSeconds: 45 * 60,
      deductedBreakSeconds: 45 * 60, // MEAL is unpaid under this shift
      netWorkSeconds: gross - 45 * 60,
      isLate: false,
      flaggedForReview: false,
      hasAdjustments: false,
      shift: { id: shift!.id, name: 'Day' },
    });
    expect(done.liveNetWorkSeconds).toBe(gross - 45 * 60);

    // Raw events: the append-only source of truth.
    const events = await prisma.attendanceEvent.findMany({
      where: { employeeId: employee.id },
      orderBy: { occurredAt: 'asc' },
    });
    expect(events.map((event) => event.eventType)).toEqual([
      'CHECK_IN',
      'BREAK_START',
      'BREAK_END',
      'CHECK_OUT',
    ]);
    expect(events.every((event) => event.source === 'EMPLOYEE_MANUAL' && event.actorUserId === user.id)).toBe(
      true,
    );
    expect(
      events.every((event) => event.idempotencyKey !== null && event.attendanceDayId === done.day!.id),
    ).toBe(true);
    expect(events[0]).toMatchObject({ note: 'Front gate', siteId: site.id });
    expect(events[0]!.occurredAt.toISOString()).toBe('2026-11-30T03:25:00.000Z');
    expect(events[1]!.metadata).toMatchObject({ breakType: 'MEAL' });

    // Self-service actions live in attendance_events, not in the admin audit log.
    expect(await auditRows(org.organization.id)).toHaveLength(0);
  });

  it('stores clientTime only as context and flags a large clock skew', async () => {
    const { employee, client } = await setup();
    setClock('2026-11-30 09:00');

    // Client claims 08:00 — an hour "earlier". The server time wins.
    const response = await act(client, 'check-in', { clientTime: '2026-11-30T02:30:00.000Z' }).expect(201);
    const today = todayOf(response);
    expect(today.openSession?.startedAt).toBe('2026-11-30T03:30:00.000Z');
    expect(today.day).toMatchObject({
      flaggedForReview: true,
      flagReason: 'Client clock differed from server time by 60 min at check-in',
      isLate: false,
    });
    const event = await prisma.attendanceEvent.findFirstOrThrow({ where: { employeeId: employee.id } });
    expect(event.occurredAt.toISOString()).toBe('2026-11-30T03:30:00.000Z');
    expect(event.clientReportedAt?.toISOString()).toBe('2026-11-30T02:30:00.000Z');

    // A small skew (2 minutes) is not flagged.
    const other = await setup();
    setClock('2026-11-30 09:00');
    const fine = todayOf(
      await act(other.client, 'check-in', { clientTime: '2026-11-30T03:32:00.000Z' }).expect(201),
    );
    expect(fine.day?.flaggedForReview).toBe(false);
  });

  it('allows several sessions on one day and sums them', async () => {
    const { client } = await setup();
    setClock('2026-11-30 09:00');
    await act(client, 'check-in').expect(201);
    setClock('2026-11-30 12:00');
    await act(client, 'check-out').expect(200);
    setClock('2026-11-30 14:00');
    const second = todayOf(await act(client, 'check-in').expect(201));
    expect(second.state).toBe('WORKING');
    expect(second.day).toMatchObject({ status: 'IN_PROGRESS', grossWorkSeconds: 3 * 3600 });
    setClock('2026-11-30 17:30');
    const done = todayOf(await act(client, 'check-out').expect(200));
    expect(done.day).toMatchObject({
      status: 'COMPLETED',
      grossWorkSeconds: 6.5 * 3600,
      netWorkSeconds: 6.5 * 3600,
      firstCheckInAt: '2026-11-30T03:30:00.000Z',
      lastCheckOutAt: '2026-11-30T12:00:00.000Z',
    });
    expect(await prisma.attendanceDay.count()).toBe(1);
    expect(await prisma.workSession.count()).toBe(2);
  });

  it('accepts a siteId for the check-in and rejects unknown or foreign sites (422)', async () => {
    const { org, client } = await setup();
    const warehouse = await createSite(org.organization.id, { name: 'Warehouse' });
    const foreign = await createSite((await createOrganization()).organization.id);
    setClock('2026-11-30 09:00');

    const bad = await act(client, 'check-in', { siteId: foreign.id }).expect(422);
    expect(errorOf(bad)).toMatchObject({
      code: 'UNPROCESSABLE',
      details: [{ path: 'siteId', message: 'Site not found' }],
    });
    expect(await prisma.workSession.count()).toBe(0);

    const ok = todayOf(await act(client, 'check-in', { siteId: warehouse.id }).expect(201));
    expect(ok.openSession?.siteId).toBe(warehouse.id);
  });
});

describe('idempotency', () => {
  it('replays the original response for the same key: one session, one event', async () => {
    const { employee, client } = await setup();
    const key = randomUUID();
    setClock('2026-11-30 09:00');
    const first = await act(client, 'check-in', { note: 'retry me' }, key).expect(201);

    // The retry arrives a minute later (poor connectivity) — it must not create anything new.
    setClock('2026-11-30 09:01');
    const replay = await act(client, 'check-in', { note: 'retry me' }, key).expect(201);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);

    expect(await prisma.workSession.count({ where: { employeeId: employee.id } })).toBe(1);
    const events = await prisma.attendanceEvent.findMany({ where: { employeeId: employee.id } });
    expect(events).toHaveLength(1);
    expect(events[0]!.idempotencyKey).toBe(key);
  });

  it('rejects the same key with a different body (409 IDEMPOTENCY_KEY_REUSED)', async () => {
    const { client } = await setup();
    const key = randomUUID();
    setClock('2026-11-30 09:00');
    await act(client, 'check-in', { note: 'first' }, key).expect(201);
    const reused = await act(client, 'check-in', { note: 'different' }, key).expect(409);
    expect(errorOf(reused).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await prisma.attendanceEvent.count()).toBe(1);
  });

  it('requires the Idempotency-Key header on all four actions', async () => {
    const { client } = await setup();
    for (const action of ['check-in', 'check-out', 'breaks/start', 'breaks/end']) {
      const response = await client.post(`/api/v1/attendance/${action}`, {}).expect(400);
      expect(errorOf(response).code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    }
    expect(await prisma.attendanceEvent.count()).toBe(0);
  });

  it('keys are per operation: the same key can be used for check-in and check-out', async () => {
    const { client } = await setup();
    const key = randomUUID();
    setClock('2026-11-30 09:00');
    await act(client, 'check-in', {}, key).expect(201);
    setClock('2026-11-30 17:00');
    const out = await act(client, 'check-out', {}, key).expect(200);
    expect(out.headers['idempotency-replayed']).toBeUndefined();
    expect(todayOf(out).state).toBe('COMPLETED');
  });
});

describe('concurrency', () => {
  it('N simultaneous check-ins with different keys create exactly one open session', async () => {
    const { employee, client } = await setup();
    setClock('2026-11-30 09:00');
    const responses = await Promise.all(Array.from({ length: 8 }, () => act(client, 'check-in')));

    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    const rejected = responses.filter((response) => response.status !== 201);
    expect(rejected).toHaveLength(7);
    for (const response of rejected) {
      expect(response.status).toBe(409);
      expect(errorOf(response).code).toBe('INVALID_STATE_TRANSITION');
    }
    expect(await prisma.workSession.count({ where: { employeeId: employee.id } })).toBe(1);
    expect(
      await prisma.attendanceEvent.count({ where: { employeeId: employee.id, eventType: 'CHECK_IN' } }),
    ).toBe(1);
    expect(await prisma.attendanceDay.count({ where: { employeeId: employee.id } })).toBe(1);
  });

  it('simultaneous engine calls without any key also yield one session (employee lock)', async () => {
    const { employee } = await setup();
    const input = {
      organizationId: employee.organizationId,
      employeeId: employee.id,
      actorUserId: employee.userId,
      at: at('2026-11-30 09:00'),
    };
    const engine = await import('../../src/modules/attendance/attendance.engine');
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => engine.checkIn(input)));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) {
      if (result.status === 'rejected')
        expect(result.reason).toMatchObject({ code: 'INVALID_STATE_TRANSITION', status: 409 });
    }
    expect(await prisma.workSession.count({ where: { employeeId: employee.id, endedAt: null } })).toBe(1);
  });

  it('a lost race against the unique index surfaces as 409 INVALID_STATE_TRANSITION, never 500', async () => {
    const { employee, client } = await setup();
    setClock('2026-11-30 09:00');
    await act(client, 'check-in').expect(201);
    const session = await prisma.workSession.findFirstOrThrow({ where: { employeeId: employee.id } });
    const engine = await import('../../src/modules/attendance/attendance.engine');
    // Simulate "the check believed there was no open break" by creating one behind the engine's back
    // while a break-start is in flight: the partial unique index is the backstop.
    await prisma.break.create({
      data: {
        organizationId: employee.organizationId,
        workSessionId: session.id,
        employeeId: employee.id,
        startedAt: at('2026-11-30 10:00'),
      },
    });
    await expect(
      prisma.break.create({
        data: {
          organizationId: employee.organizationId,
          workSessionId: session.id,
          employeeId: employee.id,
          startedAt: at('2026-11-30 10:01'),
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
    // And through the engine the same situation is a clean state error.
    await expect(
      engine.startBreak({
        organizationId: employee.organizationId,
        employeeId: employee.id,
        actorUserId: employee.userId,
        at: at('2026-11-30 10:02'),
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
  });

  it('simultaneous check-out and break-start: both orders end consistent, nothing left open', async () => {
    for (let round = 0; round < 3; round += 1) {
      const { employee, client } = await setup();
      setClock('2026-11-30 09:00');
      await act(client, 'check-in').expect(201);
      setClock('2026-11-30 12:00');

      const [out, breakStart] = await Promise.all([act(client, 'check-out'), act(client, 'breaks/start')]);
      expect(out.status).toBe(200);
      // Either the break started first (and check-out closed it) or it lost and is refused.
      expect([201, 409]).toContain(breakStart.status);
      if (breakStart.status === 409) expect(errorOf(breakStart).code).toBe('INVALID_STATE_TRANSITION');

      expect(await prisma.workSession.count({ where: { employeeId: employee.id, endedAt: null } })).toBe(0);
      expect(await prisma.break.count({ where: { employeeId: employee.id, endedAt: null } })).toBe(0);
      const day = await prisma.attendanceDay.findFirstOrThrow({ where: { employeeId: employee.id } });
      expect(day).toMatchObject({
        status: 'COMPLETED',
        grossWorkSeconds: 3 * 3600,
        netWorkSeconds: 3 * 3600,
      });
      const final = todayOf(await client.get('/api/v1/attendance/me/today').expect(200));
      expect(final.state).toBe('COMPLETED');
    }
  });
});

describe('state machine: invalid transitions (409 INVALID_STATE_TRANSITION)', () => {
  const expectRejected = async (request: Promise<{ status: number; body: unknown }>, message: string) => {
    const response = await request;
    expect(response.status).toBe(409);
    expect(errorOf(response)).toMatchObject({ code: 'INVALID_STATE_TRANSITION', message });
  };

  it('NOT_STARTED: only check-in is possible', async () => {
    const { client } = await setup();
    setClock('2026-11-30 09:00');
    await expectRejected(act(client, 'check-out'), 'You are not checked in');
    await expectRejected(act(client, 'breaks/start'), 'You must be checked in to start a break');
    await expectRejected(act(client, 'breaks/end'), 'You are not on a break');
    expect(await prisma.attendanceEvent.count()).toBe(0);
    expect(await prisma.attendanceDay.count()).toBe(0);
  });

  it('WORKING: no second check-in, no break end', async () => {
    const { client } = await setup();
    setClock('2026-11-30 09:00');
    await act(client, 'check-in').expect(201);
    setClock('2026-11-30 09:30');
    await expectRejected(act(client, 'check-in'), 'You are already checked in');
    await expectRejected(act(client, 'breaks/end'), 'You are not on a break');
  });

  it('ON_BREAK: no second break, no check-in; check-out ends the break and flags the day', async () => {
    const { employee, client } = await setup();
    setClock('2026-11-30 09:00');
    await act(client, 'check-in').expect(201);
    setClock('2026-11-30 12:00');
    await act(client, 'breaks/start', { breakType: 'REST' }).expect(201);
    setClock('2026-11-30 12:10');
    await expectRejected(act(client, 'breaks/start'), 'You are already on a break');
    await expectRejected(
      act(client, 'check-in'),
      'You are on a break in an open work session; end the break or check out first',
    );

    setClock('2026-11-30 12:20');
    const done = todayOf(await act(client, 'check-out').expect(200));
    expect(done.state).toBe('COMPLETED');
    expect(done.day).toMatchObject({
      breakSeconds: 20 * 60,
      deductedBreakSeconds: 0, // REST is paid (cap 30 min)
      flaggedForReview: true,
      flagReason: 'Checked out while on a break; the break was ended automatically',
    });
    const brk = await prisma.break.findFirstOrThrow({ where: { employeeId: employee.id } });
    expect(brk.endedAt?.toISOString()).toBe(at('2026-11-30 12:20').toISOString());
    const events = await prisma.attendanceEvent.findMany({
      where: { employeeId: employee.id },
      orderBy: { receivedAt: 'asc' },
    });
    expect(events.map((event) => `${event.eventType}:${event.source}`).sort()).toEqual(
      [
        'BREAK_END:SYSTEM',
        'BREAK_START:EMPLOYEE_MANUAL',
        'CHECK_IN:EMPLOYEE_MANUAL',
        'CHECK_OUT:EMPLOYEE_MANUAL',
      ].sort(),
    );
  });

  it('COMPLETED: check-out and breaks are rejected, a new check-in is allowed', async () => {
    const { client } = await setup();
    setClock('2026-11-30 09:00');
    await act(client, 'check-in').expect(201);
    setClock('2026-11-30 17:00');
    await act(client, 'check-out').expect(200);
    await expectRejected(act(client, 'check-out'), 'You are not checked in');
    await expectRejected(act(client, 'breaks/start'), 'You must be checked in to start a break');
    await act(client, 'check-in').expect(201);
  });

  it('replays a stored rejection for the same key instead of re-evaluating it', async () => {
    const { client } = await setup();
    const key = randomUUID();
    setClock('2026-11-30 09:00');
    await act(client, 'check-out', {}, key).expect(409);
    await act(client, 'check-in').expect(201);
    // The first check-out attempt was answered 409; retrying THAT request still answers 409.
    const replay = await act(client, 'check-out', {}, key).expect(409);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(await prisma.workSession.count({ where: { endedAt: null } })).toBe(1);
  });
});

describe('who may act', () => {
  it('a user without a linked employee record gets 403 on attendance and 404 on /employees/me', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'EMPLOYEE'));
    for (const path of [
      '/api/v1/attendance/me/today',
      '/api/v1/attendance/me',
      '/api/v1/attendance/me/summary',
    ]) {
      const response = await client.get(path).expect(403);
      expect(errorOf(response)).toMatchObject({
        code: 'FORBIDDEN',
        message: 'Your account is not linked to an employee record',
      });
    }
    expect(errorOf(await act(client, 'check-in').expect(403)).code).toBe('FORBIDDEN');
    expect(errorOf(await client.get('/api/v1/employees/me').expect(404)).code).toBe('NOT_FOUND');
  });

  it('an employee who is not ACTIVE cannot act (403) but can still read', async () => {
    const { employee, client } = await setup();
    setClock('2026-11-30 09:00');
    for (const status of ['INACTIVE', 'TERMINATED'] as const) {
      await prisma.employee.update({ where: { id: employee.id }, data: { status } });
      const response = await act(client, 'check-in').expect(403);
      expect(errorOf(response).code).toBe('FORBIDDEN');
    }
    await client.get('/api/v1/attendance/me/today').expect(200);
    expect(await prisma.workSession.count()).toBe(0);
  });

  it('requires attendance:self and authentication', async () => {
    const org = await createOrganization();
    const auditor = await loginAs(await createUserWithRole(org, 'AUDITOR'));
    expect(errorOf(await auditor.get('/api/v1/attendance/me/today').expect(403)).code).toBe('FORBIDDEN');
    expect(errorOf(await act(auditor, 'check-in').expect(403)).code).toBe('FORBIDDEN');
  });

  it('validates action bodies strictly', async () => {
    const { client } = await setup();
    for (const body of [
      { clientTime: 'yesterday' },
      { siteId: 'nope' },
      { occurredAt: '2026-11-30T03:30:00.000Z' },
      { note: '' },
    ]) {
      const response = await act(client, 'check-in', body).expect(400);
      expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    }
    expect(errorOf(await act(client, 'breaks/start', { breakType: 'NAP' }).expect(400)).code).toBe(
      'VALIDATION_ERROR',
    );
  });
});

describe('break policy', () => {
  async function dayWithBreaks(
    policy: { paidBreakTypes: Array<'MEAL' | 'REST' | 'OTHER'>; paidBreakMinutesCap: number | null } | null,
    breaks: Array<{ type: 'MEAL' | 'REST' | 'OTHER'; from: string; to: string }>,
  ) {
    const { employee } = await setup({ shift: policy === null ? null : { breakPolicy: policy } });
    const dayId = await recordSession(
      employee,
      at('2026-11-30 09:00'),
      at('2026-11-30 18:00'),
      breaks.map((item) => ({
        type: item.type,
        start: at(`2026-11-30 ${item.from}`),
        end: at(`2026-11-30 ${item.to}`),
      })),
    );
    return dayOf(dayId);
  }
  const NINE_HOURS = 9 * 3600;

  it('unpaid break types are deducted in full', async () => {
    const day = await dayWithBreaks({ paidBreakTypes: [], paidBreakMinutesCap: null }, [
      { type: 'MEAL', from: '13:00', to: '13:45' },
      { type: 'REST', from: '16:00', to: '16:15' },
    ]);
    expect(day).toMatchObject({
      grossWorkSeconds: NINE_HOURS,
      breakSeconds: 3600,
      deductedBreakSeconds: 3600,
      netWorkSeconds: NINE_HOURS - 3600,
    });
  });

  it('paid break types are not deducted when no cap applies', async () => {
    const day = await dayWithBreaks({ paidBreakTypes: ['REST', 'MEAL'], paidBreakMinutesCap: null }, [
      { type: 'MEAL', from: '13:00', to: '13:45' },
      { type: 'REST', from: '16:00', to: '16:15' },
    ]);
    expect(day).toMatchObject({ breakSeconds: 3600, deductedBreakSeconds: 0, netWorkSeconds: NINE_HOURS });
  });

  it('paid breaks beyond the daily cap are deducted; unpaid types always are', async () => {
    // REST paid up to 30 min/day; MEAL unpaid. REST total 50 min → 20 deducted; MEAL 45 deducted.
    const day = await dayWithBreaks({ paidBreakTypes: ['REST'], paidBreakMinutesCap: 30 }, [
      { type: 'REST', from: '10:00', to: '10:20' },
      { type: 'MEAL', from: '13:00', to: '13:45' },
      { type: 'REST', from: '16:00', to: '16:30' },
    ]);
    expect(day).toMatchObject({
      breakSeconds: 95 * 60,
      deductedBreakSeconds: 65 * 60,
      netWorkSeconds: NINE_HOURS - 65 * 60,
    });
  });

  it('a cap of 0 makes paid types effectively unpaid', async () => {
    const day = await dayWithBreaks({ paidBreakTypes: ['REST'], paidBreakMinutesCap: 0 }, [
      { type: 'REST', from: '10:00', to: '10:20' },
    ]);
    expect(day).toMatchObject({ breakSeconds: 1200, deductedBreakSeconds: 1200 });
  });

  it('without a shift every break is deducted', async () => {
    const day = await dayWithBreaks(null, [{ type: 'REST', from: '10:00', to: '10:20' }]);
    expect(day).toMatchObject({
      shiftId: null,
      breakSeconds: 1200,
      deductedBreakSeconds: 1200,
      netWorkSeconds: NINE_HOURS - 1200,
    });
  });
});

describe('lateness', () => {
  async function checkInAt(local: string, shift: Parameters<typeof createShift>[1] = {}) {
    const { client } = await setup({ shift });
    setClock(local);
    return todayOf(await act(client, 'check-in').expect(201)).day!;
  }

  it('on time, inside the grace period, exactly at its end, and one minute after', async () => {
    expect(await checkInAt('2026-11-30 08:40')).toMatchObject({ isLate: false, lateMinutes: 0 });
    expect(await checkInAt('2026-11-30 09:05')).toMatchObject({ isLate: false, lateMinutes: 0 });
    expect(await checkInAt('2026-11-30 09:10')).toMatchObject({ isLate: false, lateMinutes: 0 });
    // Late minutes are counted from the shift start, not from the end of the grace period.
    expect(await checkInAt('2026-11-30 09:11')).toMatchObject({ isLate: true, lateMinutes: 11 });
    expect(await checkInAt('2026-11-30 10:30')).toMatchObject({ isLate: true, lateMinutes: 90 });
  });

  it('honours a zero grace period', async () => {
    expect(await checkInAt('2026-11-30 09:00', { lateGraceMinutes: 0 })).toMatchObject({ isLate: false });
    expect(await checkInAt('2026-11-30 09:01', { lateGraceMinutes: 0 })).toMatchObject({
      isLate: true,
      lateMinutes: 1,
    });
  });

  it('is never late on a day that is not a work day of the shift, nor without a shift', async () => {
    // 2026-12-05 is a Saturday; the shift runs Monday–Friday. An unscheduled day is NOT flagged either.
    const saturday = await checkInAt('2026-12-05 11:00');
    expect(saturday).toMatchObject({
      isLate: false,
      lateMinutes: 0,
      flaggedForReview: false,
      localWorkDate: '2026-12-05',
    });
    expect(saturday.shift).not.toBeNull(); // the assigned shift is still snapshotted (break policy applies)

    const { client } = await setup({ shift: null });
    setClock('2026-11-30 11:00');
    const noShift = todayOf(await act(client, 'check-in').expect(201));
    expect(noShift.shift).toBeNull();
    expect(noShift.day).toMatchObject({ isLate: false, shift: null });
  });

  it('lateness is decided by the FIRST check-in of the day', async () => {
    const { client } = await setup();
    setClock('2026-11-30 08:50');
    await act(client, 'check-in').expect(201);
    setClock('2026-11-30 10:00');
    await act(client, 'check-out').expect(200);
    setClock('2026-11-30 12:00'); // a later second session does not make the day late
    expect(todayOf(await act(client, 'check-in').expect(201)).day).toMatchObject({
      isLate: false,
      lateMinutes: 0,
    });
  });
});

describe('overnight shifts', () => {
  const night = {
    name: 'Night',
    startLocalTime: '22:00',
    endLocalTime: '06:00',
    workDays: [1, 2, 3, 4, 5],
    lateGraceMinutes: 10,
  };

  it('a session across midnight belongs to the shift START day', async () => {
    const { client } = await setup({ shift: night });
    setClock('2026-11-30 21:55'); // Monday
    const started = todayOf(await act(client, 'check-in').expect(201));
    expect(started).toMatchObject({ localDate: '2026-11-30' });

    setClock('2026-12-01 02:00'); // Tuesday, after midnight — still Monday's work date
    const midShift = todayOf(await client.get('/api/v1/attendance/me/today').expect(200));
    expect(midShift).toMatchObject({
      state: 'WORKING',
      localDate: '2026-11-30',
      liveGrossWorkSeconds: (4 * 60 + 5) * 60,
    });

    setClock('2026-12-01 06:05');
    const done = todayOf(await act(client, 'check-out').expect(200));
    expect(done.day).toMatchObject({
      localWorkDate: '2026-11-30',
      status: 'COMPLETED',
      grossWorkSeconds: (8 * 60 + 10) * 60,
      isLate: false,
    });
    expect(await prisma.attendanceDay.count()).toBe(1);

    // Tuesday evening the next shift starts a new work date.
    setClock('2026-12-01 21:58');
    expect(todayOf(await client.get('/api/v1/attendance/me/today').expect(200))).toMatchObject({
      state: 'NOT_STARTED',
      localDate: '2026-12-01',
    });
  });

  it('a late arrival AFTER midnight is still the previous work date, and is late', async () => {
    const { client } = await setup({ shift: night });
    setClock('2026-12-01 00:30'); // 2.5 h after Monday's 22:00 start
    const today = todayOf(await client.get('/api/v1/attendance/me/today').expect(200));
    expect(today).toMatchObject({ state: 'NOT_STARTED', localDate: '2026-11-30' });

    const started = todayOf(await act(client, 'check-in').expect(201));
    expect(started.day).toMatchObject({ localWorkDate: '2026-11-30', isLate: true, lateMinutes: 150 });
  });

  it('after the overnight shift has ended, a check-in belongs to the calendar day', async () => {
    const { client } = await setup({ shift: night });
    setClock('2026-12-01 06:30'); // Monday's shift ended at 06:00
    const started = todayOf(await act(client, 'check-in').expect(201));
    expect(started.day).toMatchObject({ localWorkDate: '2026-12-01' });
  });

  it('the previous day only counts when it was a work day of the shift', async () => {
    const { client } = await setup({ shift: night }); // Monday–Friday starts
    setClock('2026-11-30 01:00'); // Monday 01:00 — Sunday is not a work day
    expect(todayOf(await act(client, 'check-in').expect(201)).day).toMatchObject({
      localWorkDate: '2026-11-30',
    });

    const other = await setup({ shift: night });
    setClock('2026-12-05 01:00'); // Saturday 01:00 — Friday's shift is still running
    expect(todayOf(await act(other.client, 'check-in').expect(201)).day).toMatchObject({
      localWorkDate: '2026-12-04',
      isLate: true,
      lateMinutes: 180,
    });
  });
});

describe('timezones', () => {
  it("uses the employee's SITE timezone when it differs from the organization's", async () => {
    // Organization in Asia/Kolkata; the employee works at a New York site (UTC−5 in December).
    const org = await createOrganization({ timezone: 'Asia/Kolkata' });
    const newYork = await createSite(org.organization.id, { name: 'New York', timezone: 'America/New_York' });
    const shift = await createShift(org.organization.id, { startLocalTime: '09:00', endLocalTime: '17:00' });
    const { user, employee } = await createWorker(org, { site: newYork, shift });
    const client = await loginAs(user);

    // 2026-12-01 20:30 in New York = 2026-12-02 01:30 UTC = 2026-12-02 07:00 in Kolkata.
    setClock('2026-12-01 20:30', 'America/New_York');
    const today = todayOf(await act(client, 'check-in').expect(201));
    expect(today).toMatchObject({ timezone: 'America/New_York', localDate: '2026-12-01' });
    expect(today.serverTime).toBe('2026-12-02T01:30:00.000Z'); // UTC date ≠ local work date
    expect(today.day).toMatchObject({
      localWorkDate: '2026-12-01',
      timezone: 'America/New_York',
      isLate: true,
    });

    const row = await prisma.attendanceDay.findFirstOrThrow({ where: { employeeId: employee.id } });
    expect(row.localWorkDate.toISOString()).toBe('2026-12-01T00:00:00.000Z');
  });

  it('falls back to the organization timezone when the employee has no site (or the site has none)', async () => {
    const org = await createOrganization({ timezone: 'Asia/Kolkata' });
    const plainSite = await createSite(org.organization.id); // timezone null
    const a = await createWorker(org, { site: null });
    const b = await createWorker(org, { site: plainSite });

    // 2026-11-30 21:00 UTC = 2026-12-01 02:30 in Kolkata.
    setClock(new Date('2026-11-30T21:00:00.000Z'));
    for (const worker of [a, b]) {
      const today = todayOf(await act(await loginAs(worker.user), 'check-in').expect(201));
      expect(today).toMatchObject({ timezone: 'Asia/Kolkata', localDate: '2026-12-01' });
    }
  });

  it('lateness is judged against the shift start in the site timezone', async () => {
    const org = await createOrganization({ timezone: 'UTC' });
    const tokyo = await createSite(org.organization.id, { timezone: 'Asia/Tokyo' });
    const shift = await createShift(org.organization.id, {
      startLocalTime: '09:00',
      endLocalTime: '18:00',
      lateGraceMinutes: 5,
    });
    const worker = await createWorker(org, { site: tokyo, shift });

    setClock('2026-11-30 09:20', 'Asia/Tokyo'); // 00:20 UTC — "early" by UTC wall time, late in Tokyo
    const today = todayOf(await act(await loginAs(worker.user), 'check-in').expect(201));
    expect(today.day).toMatchObject({ localWorkDate: '2026-11-30', isLate: true, lateMinutes: 20 });
  });
});

describe('daylight saving time (America/New_York)', () => {
  async function newYorkWorker(shift: Parameters<typeof createShift>[1]) {
    const org = await createOrganization({ timezone: 'America/New_York' });
    const created = await createShift(org.organization.id, { workDays: [1, 2, 3, 4, 5, 6, 7], ...shift });
    const worker = await createWorker(org, { shift: created });
    return { ...worker, client: await loginAs(worker.user) };
  }

  it('spring forward (2026-03-08): the lost hour is not counted as work', async () => {
    const { client } = await newYorkWorker({ startLocalTime: '22:00', endLocalTime: '06:00' });
    setClock('2026-03-07 22:00', 'America/New_York'); // Saturday evening, EST
    await act(client, 'check-in').expect(201);
    setClock('2026-03-08 06:00', 'America/New_York'); // Sunday morning, EDT — only 7 real hours later
    const done = todayOf(await act(client, 'check-out').expect(200));
    expect(done.day).toMatchObject({
      localWorkDate: '2026-03-07',
      grossWorkSeconds: 7 * 3600,
      isLate: false,
    });
  });

  it('fall back (2026-11-01): the repeated hour is counted', async () => {
    const { client } = await newYorkWorker({ startLocalTime: '22:00', endLocalTime: '06:00' });
    setClock('2026-10-31 22:00', 'America/New_York');
    await act(client, 'check-in').expect(201);
    setClock('2026-11-01 06:00', 'America/New_York'); // 9 real hours later
    const done = todayOf(await act(client, 'check-out').expect(200));
    expect(done.day).toMatchObject({ localWorkDate: '2026-10-31', grossWorkSeconds: 9 * 3600 });
  });

  it('a shift start inside the skipped hour resolves to the instant the clocks jump to', async () => {
    // 02:30 does not exist on 2026-03-08 in New York; the shift effectively starts at 03:30 EDT.
    const { client } = await newYorkWorker({
      startLocalTime: '02:30',
      endLocalTime: '10:30',
      lateGraceMinutes: 0,
    });
    setClock(new Date('2026-03-08T07:30:00.000Z')); // 03:30 EDT, the first instant of the shift
    expect(todayOf(await act(client, 'check-in').expect(201)).day).toMatchObject({
      localWorkDate: '2026-03-08',
      isLate: false,
    });

    const late = await newYorkWorker({ startLocalTime: '02:30', endLocalTime: '10:30', lateGraceMinutes: 0 });
    setClock(new Date('2026-03-08T07:45:00.000Z')); // 03:45 EDT
    expect(todayOf(await act(late.client, 'check-in').expect(201)).day).toMatchObject({
      isLate: true,
      lateMinutes: 15,
    });
  });

  it('the work date follows the local calendar on both sides of the change', async () => {
    const { client } = await newYorkWorker({ startLocalTime: '09:00', endLocalTime: '17:00' });
    setClock(new Date('2026-03-08T04:30:00.000Z')); // 2026-03-07 23:30 EST
    expect(todayOf(await client.get('/api/v1/attendance/me/today').expect(200)).localDate).toBe('2026-03-07');
    setClock(new Date('2026-03-08T05:30:00.000Z')); // 2026-03-08 00:30 EST
    expect(todayOf(await client.get('/api/v1/attendance/me/today').expect(200)).localDate).toBe('2026-03-08');
  });
});

describe('review flags', () => {
  it('flags a session longer than 16 hours at check-out (it is not repaired)', async () => {
    const { client } = await setup();
    setClock('2026-11-30 09:00');
    await act(client, 'check-in').expect(201);

    // The employee forgot to check out; next morning the session is still open.
    setClock('2026-12-01 08:00');
    const stale = todayOf(await client.get('/api/v1/attendance/me/today').expect(200));
    expect(stale).toMatchObject({
      state: 'WORKING',
      localDate: '2026-11-30',
      allowedActions: ['CHECK_OUT', 'BREAK_START'],
    });

    const done = todayOf(await act(client, 'check-out').expect(200));
    expect(done.day).toMatchObject({
      localWorkDate: '2026-11-30',
      grossWorkSeconds: 23 * 3600,
      flaggedForReview: true,
      flagReason: 'Work session longer than 16 hours',
    });
    // The check-out response describes the day that was just completed…
    expect(done).toMatchObject({ state: 'COMPLETED', localDate: '2026-11-30' });
    // …and from then on the employee starts today's work date normally.
    expect(todayOf(await client.get('/api/v1/attendance/me/today').expect(200))).toMatchObject({
      state: 'NOT_STARTED',
      localDate: '2026-12-01',
      day: null,
      allowedActions: ['CHECK_IN'],
    });
  });

  it('collects several reasons without duplicating them', async () => {
    const { client } = await setup();
    setClock('2026-11-30 09:00');
    await act(client, 'check-in', { clientTime: '2026-11-30T05:30:00.000Z' }).expect(201); // +2 h skew
    setClock('2026-11-30 12:00');
    await act(client, 'breaks/start').expect(201);
    setClock('2026-11-30 12:30');
    const done = todayOf(
      await act(client, 'check-out', { clientTime: '2026-11-30T09:00:00.000Z' }).expect(200),
    );
    expect(done.day?.flagReason).toBe(
      'Client clock differed from server time by 120 min at check-in; ' +
        'Client clock differed from server time by 120 min at check-out; ' +
        'Checked out while on a break; the break was ended automatically',
    );
  });
});

describe('assignment snapshot', () => {
  it('a day keeps the shift that was assigned when it was opened', async () => {
    const { org, employee, client, shift } = await setup();
    setClock('2026-11-30 09:30');
    const first = todayOf(await act(client, 'check-in').expect(201));
    expect(first.day).toMatchObject({ shift: { id: shift!.id }, isLate: true });

    // From tomorrow the employee is on a later shift.
    const lateShift = await createShift(org.organization.id, {
      startLocalTime: '12:00',
      endLocalTime: '20:00',
    });
    await prisma.employeeShiftAssignment.updateMany({
      where: { employeeId: employee.id },
      data: { effectiveTo: new Date('2026-11-30T00:00:00.000Z') },
    });
    await assignShift(employee, lateShift, '2026-12-01');

    setClock('2026-11-30 18:00');
    const out = todayOf(await act(client, 'check-out').expect(200));
    expect(out.day).toMatchObject({ shift: { id: shift!.id }, isLate: true, lateMinutes: 30 });

    setClock('2026-12-01 12:05');
    const next = todayOf(await act(client, 'check-in').expect(201));
    expect(next.day).toMatchObject({
      localWorkDate: '2026-12-01',
      shift: { id: lateShift.id },
      isLate: false,
    });
  });
});
