import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { DEMO_PASSWORD, runSeed } from '../../prisma/seed';
import { clock } from '../../src/common/utils/clock';
import { computeDayTotals } from '../../src/modules/attendance/attendance.rules';
import { toScheduleShift } from '../../src/modules/employees/employees.schedule';
import { SEED_MARKER_ACTION } from '../../src/seed/workforce.seed';
import { ApiClient } from '../helpers/api';
import { prisma } from '../helpers/db';
import { at, setClock, useControlledClock } from '../helpers/factories.workforce';

/**
 * The demo workforce seed (src/seed/workforce.seed.ts) against the real database: what it
 * creates, that a second run changes nothing, that a run on a later day only appends, and that
 * the reports reconcile with the attendance rows it produced.
 */

const DEV_ENV = { NODE_ENV: 'development' } as NodeJS.ProcessEnv;
const ZONE = 'Asia/Kolkata';
const SEED_TIMEOUT = 180_000;

useControlledClock();

const iso = (value: Date) => value.toISOString().slice(0, 10);
const dbDate = (value: string) => new Date(`${value}T00:00:00.000Z`);
const localDate = (instant: Date) => DateTime.fromJSDate(instant, { zone: ZONE }).toISODate() as string;

/** Every row the seed writes, in a stable order — two equal snapshots mean nothing was touched. */
async function snapshot() {
  const byId = { orderBy: { id: 'asc' } } as const;
  const [
    departments,
    employees,
    shifts,
    assignments,
    days,
    sessions,
    breaks,
    events,
    corrections,
    cameras,
    audits,
  ] = await Promise.all([
    prisma.department.findMany(byId),
    prisma.employee.findMany(byId),
    prisma.shift.findMany(byId),
    prisma.employeeShiftAssignment.findMany(byId),
    prisma.attendanceDay.findMany(byId),
    prisma.workSession.findMany(byId),
    prisma.break.findMany(byId),
    prisma.attendanceEvent.findMany(byId),
    prisma.correctionRequest.findMany(byId),
    prisma.camera.count(),
    prisma.auditLog.findMany({ ...byId, select: { id: true, action: true } }),
  ]);
  return {
    departments,
    // The base seed re-links the three demo logins on every run, which bumps `updatedAt`.
    employees: employees.map(({ updatedAt: _updatedAt, ...employee }) => employee),
    shifts,
    assignments,
    days,
    sessions,
    breaks,
    events,
    corrections,
    cameras,
    audits,
  };
}

async function employeeByCode(code: string) {
  return prisma.employee.findFirstOrThrow({ where: { employeeCode: code } });
}

async function dayOf(code: string, date: string) {
  return prisma.attendanceDay.findFirst({
    where: { employee: { employeeCode: code }, localWorkDate: dbDate(date) },
    include: {
      shift: true,
      workSessions: { include: { breaks: { orderBy: { startedAt: 'asc' } } }, orderBy: { startedAt: 'asc' } },
      events: { orderBy: [{ receivedAt: 'asc' }, { occurredAt: 'asc' }] },
    },
  });
}

async function loginDemo(email: string): Promise<ApiClient> {
  const client = new ApiClient();
  expect((await client.login(email, DEMO_PASSWORD)).status).toBe(200);
  return client;
}

/** All pages of a paginated endpoint. */
async function fetchAll<T, M = unknown>(client: ApiClient, path: string): Promise<{ rows: T[]; meta: M }> {
  const rows: T[] = [];
  for (let page = 1; ; page += 1) {
    const response = await client.get(`${path}&pageSize=100&page=${page}`).expect(200);
    const body = response.body as { data: T[]; meta: M & { totalPages: number } };
    rows.push(...body.data);
    if (page >= body.meta.totalPages) return { rows, meta: body.meta };
  }
}

describe('workforce seed — Tuesday 2026-12-22 10:30 IST', () => {
  // Mon 21 Dec is "yesterday"; the 21-day history is 1 … 21 December.
  const pin = () => setClock('2026-12-22 10:30', ZONE);

  it(
    'creates departments, employees, shifts and assignments',
    async () => {
      pin();
      await runSeed(prisma, { ...DEV_ENV, SEED_ATTENDANCE_DAYS: '0' });

      const departments = await prisma.department.findMany({
        include: { manager: true, site: true },
        orderBy: { name: 'asc' },
      });
      expect(departments.map((d) => [d.name, d.site?.name ?? null, d.manager?.employeeCode ?? null])).toEqual(
        [
          ['Administration', null, null],
          ['Operations', 'Head Office', 'EMP-0001'],
          ['Security', 'Head Office', 'EMP-0006'],
          ['Warehouse & Logistics', 'Warehouse', 'EMP-0009'],
        ],
      );

      const employees = await prisma.employee.findMany({
        include: { site: true, manager: true, user: true },
        orderBy: { employeeCode: 'asc' },
      });
      expect(employees.map((employee) => employee.employeeCode)).toEqual(
        Array.from({ length: 14 }, (_, index) => `EMP-${String(index + 1).padStart(4, '0')}`),
      );
      expect(employees.filter((employee) => employee.status === 'ACTIVE')).toHaveLength(13);
      expect(new Set(employees.map((employee) => employee.site?.name))).toEqual(
        new Set(['Head Office', 'Warehouse']),
      );
      expect(
        employees.every((employee) => employee.departmentId !== null && employee.hireDate !== null),
      ).toBe(true);
      // The demo manager's direct reports include the demo employee.
      const reports = employees.filter((employee) => employee.manager?.employeeCode === 'EMP-0001');
      expect(reports.map((employee) => employee.employeeCode)).toEqual([
        'EMP-0002',
        'EMP-0003',
        'EMP-0004',
        'EMP-0005',
        'EMP-0006',
      ]);
      expect(reports[0]?.user?.email).toBe('employee@demo.local');
      expect(employees.find((employee) => employee.employeeCode === 'EMP-0001')?.user?.email).toBe(
        'manager@demo.local',
      );
      // Only the three demo logins are linked to users.
      expect(employees.filter((employee) => employee.userId !== null)).toHaveLength(3);
      // The recent hire joined ten days before the run.
      expect(iso(employees.find((employee) => employee.employeeCode === 'EMP-0013')!.hireDate!)).toBe(
        '2026-12-12',
      );

      const shifts = await prisma.shift.findMany({ orderBy: { name: 'asc' } });
      expect(shifts).toMatchObject([
        {
          name: 'Day Shift',
          startLocalTime: '09:00',
          endLocalTime: '18:00',
          workDays: [1, 2, 3, 4, 5],
          breakPolicy: { paidBreakTypes: ['REST'], paidBreakMinutesCap: 30 },
        },
        { name: 'Night Shift', startLocalTime: '22:00', endLocalTime: '06:00' },
        { name: 'Warehouse Early Shift', startLocalTime: '07:00', endLocalTime: '16:00' },
      ]);

      // Every active employee with fixed hours has an assignment in effect today.
      const today = dbDate('2026-12-22');
      const current = await prisma.employeeShiftAssignment.findMany({
        where: {
          effectiveFrom: { lte: today },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }],
        },
        include: { employee: true, shift: true },
      });
      expect(current.map((a) => a.employee.employeeCode).sort()).toEqual(
        employees
          .filter((e) => e.status === 'ACTIVE' && e.employeeCode !== 'EMP-0012')
          .map((e) => e.employeeCode),
      );
      expect(current.find((a) => a.employee.employeeCode === 'EMP-0008')?.shift.name).toBe('Night Shift');
      // … and one future-dated assignment exists (it can be deleted through the API).
      const future = await prisma.employeeShiftAssignment.findMany({
        where: { effectiveFrom: { gt: today } },
        include: { employee: true, shift: true },
      });
      expect(future).toHaveLength(1);
      expect(future[0]).toMatchObject({
        employee: { employeeCode: 'EMP-0005' },
        shift: { name: 'Night Shift' },
      });
      expect(iso(future[0]!.effectiveFrom)).toBe('2027-01-05');

      // Master data only: no attendance was generated.
      expect(await prisma.attendanceDay.count()).toBe(0);
      expect(await prisma.auditLog.count({ where: { action: SEED_MARKER_ACTION } })).toBe(0);

      // A second run changes nothing.
      const before = await snapshot();
      await runSeed(prisma, { ...DEV_ENV, SEED_ATTENDANCE_DAYS: '0' });
      expect(await snapshot()).toEqual(before);
    },
    SEED_TIMEOUT,
  );

  it(
    'generates 21 days of attendance through the engine and leaves today open',
    async () => {
      const now = pin();
      await runSeed(prisma, DEV_ENV);

      // ── range ──
      const range = await prisma.attendanceDay.aggregate({
        _min: { localWorkDate: true },
        _max: { localWorkDate: true },
      });
      expect(iso(range._min.localWorkDate!)).toBe('2026-12-01');
      expect(iso(range._max.localWorkDate!)).toBe('2026-12-21');
      expect(await prisma.attendanceEvent.count({ where: { occurredAt: { gt: now } } })).toBe(0);
      expect(
        await prisma.workSession.count({
          where: { OR: [{ startedAt: { gt: now } }, { endedAt: { gt: now } }] },
        }),
      ).toBe(0);
      const marker = await prisma.auditLog.findMany({ where: { action: SEED_MARKER_ACTION } });
      expect(marker).toHaveLength(1);
      expect(marker[0]?.metadata).toEqual({
        from: '2026-12-01',
        to: '2026-12-21',
        employees: 14,
        attendanceDays: await prisma.attendanceDay.count(),
      });

      // ── stored totals are exactly what the rules derive from the sessions ──
      const days = await prisma.attendanceDay.findMany({
        include: { shift: true, workSessions: { include: { breaks: true } }, employee: true },
      });
      expect(days.length).toBeGreaterThan(120);
      for (const day of days) {
        const totals = computeDayTotals({
          sessions: day.workSessions,
          shift: day.shift ? toScheduleShift(day.shift) : null,
          workDate: iso(day.localWorkDate),
          zone: day.timezone,
        });
        expect(
          {
            status: day.status,
            firstCheckInAt: day.firstCheckInAt,
            lastCheckOutAt: day.lastCheckOutAt,
            isLate: day.isLate,
            lateMinutes: day.lateMinutes,
            grossWorkSeconds: day.grossWorkSeconds,
            breakSeconds: day.breakSeconds,
            deductedBreakSeconds: day.deductedBreakSeconds,
            netWorkSeconds: day.netWorkSeconds,
          },
          `${day.employee.employeeCode} ${iso(day.localWorkDate)}`,
        ).toEqual(totals);
        expect(day.flaggedForReview).toBe(false);
      }
      // Every session and break has its raw events.
      const [sessions, checkIns, breakRows, breakStarts] = await Promise.all([
        prisma.workSession.count(),
        prisma.attendanceEvent.count({ where: { eventType: 'CHECK_IN' } }),
        prisma.break.count(),
        prisma.attendanceEvent.count({ where: { eventType: 'BREAK_START' } }),
      ]);
      expect(checkIns).toBe(sessions);
      expect(breakStarts).toBe(breakRows);
      const breakTypes = await prisma.break.groupBy({ by: ['breakType'], _count: { _all: true } });
      expect(breakTypes.map((entry) => entry.breakType).sort()).toEqual(['MEAL', 'OTHER', 'REST']);

      // ── variety ──
      expect(days.filter((day) => day.isLate).length).toBeGreaterThan(5);
      expect(days.filter((day) => day.workSessions.length > 1).length).toBeGreaterThan(2);
      const inactive = await employeeByCode('EMP-0014');
      expect(days.some((day) => day.employeeId === inactive.id)).toBe(false);
      const recentHire = days.filter((day) => day.employee.employeeCode === 'EMP-0013');
      expect(recentHire.length).toBeGreaterThan(3);
      expect(recentHire.every((day) => iso(day.localWorkDate) >= '2026-12-12')).toBe(true);
      // Without a shift every break is deducted and nobody is late.
      const flexible = days.filter((day) => day.employee.employeeCode === 'EMP-0012');
      expect(flexible.length).toBeGreaterThan(3);
      expect(
        flexible.every(
          (day) => day.shiftId === null && !day.isLate && day.deductedBreakSeconds === day.breakSeconds,
        ),
      ).toBe(true);

      // ── the demo employee's scripted days (Day Shift, Mon–Fri) ──
      const clean = (await dayOf('EMP-0002', '2026-12-21'))!;
      expect(clean).toMatchObject({ status: 'COMPLETED', isLate: false, hasAdjustments: false });
      expect(clean.workSessions).toHaveLength(1);
      const [meal, rest] = clean.workSessions[0]!.breaks;
      expect([meal?.breakType, rest?.breakType]).toEqual(['MEAL', 'REST']);
      const seconds = (item: { startedAt: Date; endedAt: Date | null }) =>
        Math.floor((item.endedAt!.getTime() - item.startedAt.getTime()) / 1000);
      // MEAL is unpaid; REST is paid up to 30 minutes.
      expect(clean.deductedBreakSeconds).toBe(seconds(meal!) + Math.max(0, seconds(rest!) - 30 * 60));
      expect(clean.netWorkSeconds).toBe(clean.grossWorkSeconds - clean.deductedBreakSeconds);
      expect(clean.events.map((event) => event.eventType)).toEqual([
        'CHECK_IN',
        'BREAK_START',
        'BREAK_END',
        'BREAK_START',
        'BREAK_END',
        'CHECK_OUT',
      ]);
      const demoUser = await prisma.user.findUniqueOrThrow({ where: { email: 'employee@demo.local' } });
      expect(
        clean.events.every(
          (event) => event.actorUserId === demoUser.id && event.source === 'EMPLOYEE_MANUAL',
        ),
      ).toBe(true);

      const late = (await dayOf('EMP-0002', '2026-12-18'))!;
      expect(late.isLate).toBe(true);
      expect(late.lateMinutes).toBeGreaterThanOrEqual(14);
      expect(late.firstCheckInAt!.getTime()).toBeGreaterThan(at('2026-12-18 09:10').getTime());

      const threeBreaks = (await dayOf('EMP-0002', '2026-12-15'))!;
      expect(threeBreaks.workSessions[0]!.breaks.map((item) => item.breakType)).toEqual([
        'OTHER',
        'MEAL',
        'REST',
      ]);
      expect((await dayOf('EMP-0002', '2026-12-14'))!.workSessions).toHaveLength(2);

      // Forgotten check-out → correction approved by the demo manager.
      const corrected = (await dayOf('EMP-0002', '2026-12-17'))!;
      expect(corrected).toMatchObject({ status: 'COMPLETED', hasAdjustments: true });
      expect(corrected.lastCheckOutAt).toEqual(at('2026-12-17 18:06'));
      expect(corrected.events.map((event) => event.eventType)).toEqual([
        'CHECK_IN',
        'BREAK_START',
        'BREAK_END',
        'ADMIN_ADJUSTMENT',
      ]);
      const corrections = await prisma.correctionRequest.findMany({
        include: { reviewedBy: true, employee: true },
        orderBy: { localWorkDate: 'asc' },
      });
      expect(corrections).toHaveLength(2);
      const [pending, approved] = corrections;
      const manager = await prisma.user.findUniqueOrThrow({ where: { email: 'manager@demo.local' } });
      expect(approved).toMatchObject({
        status: 'APPROVED',
        type: 'EDIT_SESSION',
        attendanceDayId: corrected.id,
        requestedById: demoUser.id,
        reviewedById: manager.id,
        employee: { employeeCode: 'EMP-0002' },
      });
      expect(corrected.events.at(-1)).toMatchObject({
        correctionRequestId: approved!.id,
        actorUserId: manager.id,
        source: 'ADMIN_MANUAL',
      });
      // Not recorded at all → a request that is still pending, for a day without attendance.
      expect(pending).toMatchObject({
        status: 'PENDING',
        type: 'ADD_SESSION',
        attendanceDayId: null,
        requestedById: demoUser.id,
        reviewedById: null,
      });
      expect(iso(pending!.localWorkDate)).toBe('2026-12-16');
      expect(await dayOf('EMP-0002', '2026-12-16')).toBeNull();

      // ── a check-out that is still missing ──
      const open = await prisma.workSession.findMany({
        where: { endedAt: null, voidedAt: null },
        include: { employee: true },
      });
      expect(open.map((session) => session.employee.employeeCode)).toEqual(['EMP-0007']);
      expect(await dayOf('EMP-0007', '2026-12-21')).toMatchObject({
        status: 'IN_PROGRESS',
        lastCheckOutAt: null,
      });

      // ── the overnight worker: the work date is the day the shift starts ──
      const night = (await dayOf('EMP-0008', '2026-12-21'))!;
      expect(night).toMatchObject({ status: 'COMPLETED', shift: { name: 'Night Shift' } });
      expect(localDate(night.firstCheckInAt!)).toBe('2026-12-21');
      expect(localDate(night.lastCheckOutAt!)).toBe('2026-12-22');
      expect(night.workSessions).toHaveLength(1);

      // ── the admin adjustment (Warehouse Early Shift works Saturdays: Mon 21, Sat 19, Fri 18) ──
      const adjusted = (await dayOf('EMP-0010', '2026-12-18'))!;
      const admin = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@demo.local' } });
      expect(adjusted.hasAdjustments).toBe(true);
      expect(adjusted.events.at(-1)).toMatchObject({
        eventType: 'ADMIN_ADJUSTMENT',
        correctionRequestId: null,
        actorUserId: admin.id,
      });
      expect(await prisma.attendanceEvent.count({ where: { eventType: 'ADMIN_ADJUSTMENT' } })).toBe(2);
      expect(await prisma.attendanceDay.count({ where: { hasAdjustments: true } })).toBe(2);

      // ── the audit trail is the real one ──
      const audits = await prisma.auditLog.groupBy({ by: ['action'], _count: { _all: true } });
      const auditCount = (action: string) =>
        audits.find((entry) => entry.action === action)?._count._all ?? 0;
      expect(auditCount('correction.requested')).toBe(2);
      expect(auditCount('correction.approved')).toBe(1);
      expect(auditCount('attendance.adjusted')).toBe(2);

      // ── today is untouched: the demo employee can check in ──
      expect(
        await prisma.attendanceDay.count({ where: { localWorkDate: { gte: dbDate('2026-12-22') } } }),
      ).toBe(0);
      const employee = await loginDemo('employee@demo.local');
      const today = (await employee.get('/api/v1/attendance/me/today').expect(200)).body as {
        data: {
          state: string;
          localDate: string;
          day: unknown;
          allowedActions: string[];
          shift: { name: string };
        };
      };
      expect(today.data).toMatchObject({
        state: 'NOT_STARTED',
        localDate: '2026-12-22',
        day: null,
        allowedActions: ['CHECK_IN'],
        shift: { name: 'Day Shift' },
      });
      await employee
        .post('/api/v1/attendance/check-in', {})
        .set('Idempotency-Key', 'seed-test-check-in-1')
        .expect(201);
    },
    SEED_TIMEOUT,
  );

  it(
    'is idempotent, and a run on the next day only appends that day',
    async () => {
      pin();
      await runSeed(prisma, DEV_ENV);
      const first = await snapshot();

      await runSeed(prisma, DEV_ENV);
      expect(await snapshot()).toEqual(first);

      // Wednesday: Tuesday 22 Dec has become "yesterday".
      setClock('2026-12-23 08:00', ZONE);
      await runSeed(prisma, DEV_ENV);
      const second = await snapshot();

      const firstDayIds = new Set(first.days.map((day) => day.id));
      expect(second.days.filter((day) => firstDayIds.has(day.id))).toEqual(first.days);
      const added = second.days.filter((day) => !firstDayIds.has(day.id));
      expect(added.length).toBeGreaterThan(5);
      expect(new Set(added.map((day) => iso(day.localWorkDate)))).toEqual(new Set(['2026-12-22']));
      // History is append-only: every earlier session, break, event and correction is unchanged.
      for (const key of ['sessions', 'breaks', 'events', 'corrections'] as const) {
        const ids = new Set(first[key].map((row) => row.id));
        expect((second[key] as Array<{ id: string }>).filter((row) => ids.has(row.id))).toEqual(first[key]);
      }
      expect(second.corrections).toHaveLength(2);
      expect(second.events.filter((event) => event.eventType === 'ADMIN_ADJUSTMENT')).toHaveLength(2);
      // Master data is not recreated or rewritten.
      expect(second.departments).toEqual(first.departments);
      expect(second.employees).toEqual(first.employees);
      expect(second.shifts).toEqual(first.shifts);
      expect(second.assignments).toEqual(first.assignments);
      // The employee whose session is still open got nothing new; the new "today" is open again.
      const stuck = await employeeByCode('EMP-0007');
      expect(added.some((day) => day.employeeId === stuck.id)).toBe(false);
      expect(
        await prisma.attendanceDay.count({ where: { localWorkDate: { gte: dbDate('2026-12-23') } } }),
      ).toBe(0);
      expect(second.audits.filter((row) => row.action === SEED_MARKER_ACTION)).toHaveLength(2);

      await runSeed(prisma, DEV_ENV);
      expect(await snapshot()).toEqual(second);
    },
    SEED_TIMEOUT,
  );

  it(
    'reports reconcile with the attendance rows of the seeded range',
    async () => {
      const now = pin();
      await runSeed(prisma, DEV_ENV);
      const from = '2026-12-01';
      const to = '2026-12-21';

      // Independent expectation, straight from the tables.
      const days = await prisma.attendanceDay.findMany({ where: { firstCheckInAt: { not: null } } });
      const employees = await prisma.employee.findMany({
        include: { shiftAssignments: { include: { shift: true } } },
      });
      const attendedKeys = new Set(days.map((day) => `${day.employeeId}|${iso(day.localWorkDate)}`));
      let expectedAbsent = 0;
      let expectedScheduled = 0;
      for (const employee of employees) {
        if (employee.status !== 'ACTIVE') continue;
        for (
          let date = DateTime.fromISO(from, { zone: 'utc' });
          date.toISODate()! <= to;
          date = date.plus({ days: 1 })
        ) {
          const day = date.toISODate()!;
          if (employee.hireDate && day < iso(employee.hireDate)) continue;
          const assignment = employee.shiftAssignments.find(
            (a) => iso(a.effectiveFrom) <= day && (a.effectiveTo === null || iso(a.effectiveTo) >= day),
          );
          if (!assignment || !assignment.shift.workDays.includes(date.weekday)) continue;
          expectedScheduled += 1;
          if (!attendedKeys.has(`${employee.id}|${day}`)) expectedAbsent += 1;
        }
      }
      const expected = {
        present: days.length,
        late: days.filter((day) => day.isLate).length,
        absent: expectedAbsent,
        totalNetWorkSeconds: days.reduce((sum, day) => sum + day.netWorkSeconds, 0),
      };
      expect(expected.absent).toBeGreaterThan(3);
      expect(expected.late).toBeGreaterThan(5);

      const admin = await loginDemo('admin@demo.local');
      type ReportRow = { status: string; netWorkSeconds: number; employeeId: string; localWorkDate: string };
      type ReportMeta = { total: number; summary: typeof expected };
      const report = await fetchAll<ReportRow, ReportMeta>(
        admin,
        `/api/v1/reports/attendance?from=${from}&to=${to}`,
      );
      expect(report.meta.summary).toEqual(expected);
      expect(report.meta.total).toBe(expected.present + expected.absent);
      expect(report.rows).toHaveLength(report.meta.total);
      expect(report.rows.filter((row) => row.status === 'ABSENT')).toHaveLength(expected.absent);
      expect(report.rows.filter((row) => row.status === 'LATE')).toHaveLength(expected.late);
      expect(report.rows.reduce((sum, row) => sum + row.netWorkSeconds, 0)).toBe(
        expected.totalNetWorkSeconds,
      );
      // The demo employee's unrecorded day is an absence in the report.
      const demo = await employeeByCode('EMP-0002');
      expect(
        report.rows.find((row) => row.employeeId === demo.id && row.localWorkDate === '2026-12-16')?.status,
      ).toBe('ABSENT');

      // GET /attendance for the same range lists exactly the attended days.
      type DayRow = { id: string; netWorkSeconds: number; isLate: boolean };
      const list = await fetchAll<DayRow, { total: number }>(
        admin,
        `/api/v1/attendance?from=${from}&to=${to}`,
      );
      expect(list.meta.total).toBe(expected.present);
      expect(list.rows.map((row) => row.id).sort()).toEqual(days.map((day) => day.id).sort());
      expect(list.rows.reduce((sum, row) => sum + row.netWorkSeconds, 0)).toBe(expected.totalNetWorkSeconds);
      expect(list.rows.filter((row) => row.isLate)).toHaveLength(expected.late);

      // The working-hours report adds up to the same totals.
      type HoursRow = {
        employeeCode: string;
        daysScheduled: number;
        daysWorked: number;
        daysAbsent: number;
        lateDays: number;
        netWorkSeconds: number;
      };
      const hours = await fetchAll<HoursRow>(admin, `/api/v1/reports/working-hours?from=${from}&to=${to}`);
      const total = (pick: (row: HoursRow) => number) => hours.rows.reduce((sum, row) => sum + pick(row), 0);
      expect(hours.rows.map((row) => row.employeeCode)).toEqual(
        employees
          .filter((e) => e.status === 'ACTIVE')
          .map((e) => e.employeeCode)
          .sort(),
      );
      expect(total((row) => row.daysWorked)).toBe(expected.present);
      expect(total((row) => row.daysAbsent)).toBe(expected.absent);
      expect(total((row) => row.lateDays)).toBe(expected.late);
      expect(total((row) => row.netWorkSeconds)).toBe(expected.totalNetWorkSeconds);
      expect(total((row) => row.daysScheduled)).toBe(expectedScheduled);

      // The manager's team scope: own record, direct reports and the managed department.
      const manager = await loginDemo('manager@demo.local');
      const team = await fetchAll<{ employee: { employeeCode: string } }>(
        manager,
        `/api/v1/attendance?from=${from}&to=${to}`,
      );
      expect([...new Set(team.rows.map((row) => row.employee.employeeCode))].sort()).toEqual([
        'EMP-0001',
        'EMP-0002',
        'EMP-0003',
        'EMP-0004',
        'EMP-0005',
        'EMP-0006',
      ]);
      const queue = (
        await manager.get('/api/v1/attendance/corrections?scope=review&status=PENDING').expect(200)
      ).body as {
        data: Array<{ employee: { employeeCode: string }; type: string }>;
        meta: { total: number };
      };
      expect(queue.meta.total).toBe(1);
      expect(queue.data[0]).toMatchObject({ employee: { employeeCode: 'EMP-0002' }, type: 'ADD_SESSION' });

      // The dashboard for yesterday agrees with the report for that single day.
      const yesterday = await fetchAll<ReportRow, ReportMeta>(
        admin,
        `/api/v1/reports/attendance?from=${to}&to=${to}`,
      );
      const dashboard = (await admin.get(`/api/v1/dashboard/summary?date=${to}`).expect(200)).body as {
        data: { attendance: { present: number; late: number; absent: number }; pendingCorrections: number };
      };
      expect(dashboard.data.attendance).toMatchObject({
        present: yesterday.meta.summary.present,
        late: yesterday.meta.summary.late,
        absent: yesterday.meta.summary.absent,
      });
      expect(dashboard.data.pendingCorrections).toBe(1);
      expect(now.getTime()).toBe(clock.now().getTime());
    },
    SEED_TIMEOUT,
  );
});

describe('workforce seed — other moments', () => {
  it(
    'at 02:30 the overnight shift is still running: nothing is written in the future',
    async () => {
      const now = setClock('2026-12-22 02:30', ZONE);
      await runSeed(prisma, DEV_ENV);

      expect(await prisma.attendanceEvent.count({ where: { occurredAt: { gt: now } } })).toBe(0);
      expect(
        await prisma.break.count({ where: { OR: [{ startedAt: { gt: now } }, { endedAt: { gt: now } }] } }),
      ).toBe(0);
      const open = await prisma.workSession.findMany({
        where: { endedAt: null, voidedAt: null },
        include: { employee: true },
        orderBy: { startedAt: 'asc' },
      });
      expect(open.map((session) => session.employee.employeeCode)).toEqual(['EMP-0007', 'EMP-0008']);
      expect(await dayOf('EMP-0008', '2026-12-21')).toMatchObject({ status: 'IN_PROGRESS' });
      expect(
        await prisma.attendanceDay.count({ where: { localWorkDate: { gte: dbDate('2026-12-22') } } }),
      ).toBe(0);

      const first = await snapshot();
      await runSeed(prisma, DEV_ENV);
      expect(await snapshot()).toEqual(first);
    },
    SEED_TIMEOUT,
  );

  it(
    'with the real clock: idempotent, today open, and a shorter history on request',
    async () => {
      clock.reset();
      await runSeed(prisma, { ...DEV_ENV, SEED_ATTENDANCE_DAYS: '7' });
      const first = await snapshot();
      await runSeed(prisma, { ...DEV_ENV, SEED_ATTENDANCE_DAYS: '7' });
      expect(await snapshot()).toEqual(first);

      const today = DateTime.now().setZone(ZONE).toISODate()!;
      const earliest = DateTime.fromISO(today, { zone: 'utc' }).minus({ days: 7 }).toISODate()!;
      expect(first.days.length).toBeGreaterThan(20);
      expect(
        first.days.every((day) => iso(day.localWorkDate) >= earliest && iso(day.localWorkDate) < today),
      ).toBe(true);
      expect(first.events.every((event) => event.occurredAt.getTime() <= Date.now())).toBe(true);

      const demo = await employeeByCode('EMP-0002');
      expect(
        await prisma.workSession.count({ where: { employeeId: demo.id, endedAt: null, voidedAt: null } }),
      ).toBe(0);
      const employee = await loginDemo('employee@demo.local');
      const body = (await employee.get('/api/v1/attendance/me/today').expect(200)).body as {
        data: { state: string; allowedActions: string[] };
      };
      expect(body.data).toMatchObject({ state: 'NOT_STARTED', allowedActions: ['CHECK_IN'] });
    },
    SEED_TIMEOUT,
  );

  it('rejects an invalid SEED_ATTENDANCE_DAYS', async () => {
    await expect(runSeed(prisma, { ...DEV_ENV, SEED_ATTENDANCE_DAYS: 'lots' })).rejects.toThrow(
      /SEED_ATTENDANCE_DAYS/,
    );
    await expect(runSeed(prisma, { ...DEV_ENV, SEED_ATTENDANCE_DAYS: '93' })).rejects.toThrow(
      /SEED_ATTENDANCE_DAYS/,
    );
  });
});
