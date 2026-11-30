import type { Prisma } from '@prisma/client';
import { hasPermission, type Principal } from '../../common/auth/principal';
import { employeeScopeWhere, isEmployeeInScope } from '../../common/auth/scope';
import { isUniqueViolation, prisma, type DbClient } from '../../common/db/prisma';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
} from '../../common/errors';
import { clock } from '../../common/utils/clock';
import {
  addDays,
  daysInclusive,
  dbDateToIso,
  isoToDbDate,
  localDateOf,
  toLocalDate,
  type IsoDate,
} from '../../common/utils/dates';
import { paginated, toSkipTake, type PaginatedResponse } from '../../common/validation';
import { assignmentOn, loadAssignments, toScheduleShift } from '../employees/employees.schedule';
import { isScheduledOn, scheduledMinutes } from '../shifts/shifts.rules';
import { applyChange, type ApplyChangeResult } from './attendance.changes';
import { resolveWorkDateFor } from './attendance.engine';
import { toCorrectionDto, toDayDto, toEventDto, toSessionDto, toBreakDto } from './attendance.mappers';
import {
  ATTENDANCE_TX,
  correctionInclude,
  dayInclude,
  dayWithSessionsInclude,
  eventInclude,
  findOpenSession,
  loadEmployeeContext,
  lockEmployee,
  type CorrectionRecord,
  type DayWithSessions,
} from './attendance.repository';
import { allowedActions, computeDayTotals, deriveState, type AttendanceState } from './attendance.rules';
import type {
  AdjustmentBody,
  AttendanceDayDetailDto,
  AttendanceDayDto,
  AttendanceSummaryDto,
  AttendanceTodayDto,
  CorrectionRequestDto,
  ListAttendanceQuery,
  MyAttendanceQuery,
  MySummaryQuery,
} from './attendance.schema';

const MAX_SUMMARY_DAYS = 366;

/** `attendance:self` features need a linked employee record. */
export function requireOwnEmployeeId(principal: Principal): string {
  if (!principal.employeeId) {
    throw new ForbiddenError('Your account is not linked to an employee record');
  }
  return principal.employeeId;
}

async function organizationTimezone(db: DbClient, organizationId: string): Promise<string> {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { timezone: true },
  });
  return organization?.timezone ?? 'UTC';
}

// ───────────────────────── today ─────────────────────────

/**
 * The employee's current attendance state. While a session is open it refers to that session's
 * work date (even if it started yesterday); otherwise to the work date `now` falls on.
 *
 * `anchorDayId` is used for the response of an action: when no session is open any more, the
 * answer describes the day that was just acted on (e.g. the overnight shift that was checked out
 * at 06:05) rather than a new, still empty work date.
 */
export async function getToday(
  organizationId: string,
  employeeId: string,
  now: Date,
  anchorDayId?: string,
): Promise<AttendanceTodayDto> {
  const employee = await loadEmployeeContext(prisma, organizationId, employeeId);
  if (!employee) throw new NotFoundError('Employee not found');

  const open = await findOpenSession(prisma, employee.id);
  let day: DayWithSessions | null;
  let workDate: IsoDate;
  let assignedShift: ReturnType<typeof toScheduleShift> | null = null;

  const pinnedDayId = open?.attendanceDayId ?? anchorDayId;
  const pinned = pinnedDayId
    ? await prisma.attendanceDay.findFirst({
        where: { id: pinnedDayId, employeeId: employee.id },
        include: dayWithSessionsInclude,
      })
    : null;
  if (pinned) {
    day = pinned;
    workDate = dbDateToIso(pinned.localWorkDate);
  } else {
    const resolved = await resolveWorkDateFor(prisma, employee, now);
    workDate = resolved.workDate;
    assignedShift = resolved.assignment?.shift ?? null;
    day = await prisma.attendanceDay.findUnique({
      where: { employeeId_localWorkDate: { employeeId: employee.id, localWorkDate: isoToDbDate(workDate) } },
      include: dayWithSessionsInclude,
    });
  }

  const shift = day ? (day.shift ? toScheduleShift(day.shift) : null) : assignedShift;
  const zone = day?.timezone ?? employee.zone;
  const live = day
    ? computeDayTotals({ sessions: day.workSessions, shift, workDate, zone, liveAt: now })
    : { grossWorkSeconds: 0, breakSeconds: 0, netWorkSeconds: 0 };
  const openBreak = open?.breaks.find((item) => item.endedAt === null) ?? null;
  const state = deriveState({
    hasOpenSession: open !== null,
    hasOpenBreak: openBreak !== null,
    hasCompletedSessionToday:
      day?.workSessions.some((session) => session.voidedAt === null && session.endedAt !== null) ?? false,
  });

  return {
    state,
    serverTime: now.toISOString(),
    timezone: zone,
    localDate: workDate,
    shift: shift
      ? {
          id: shift.id,
          name: shift.name,
          startLocalTime: shift.startLocalTime,
          endLocalTime: shift.endLocalTime,
          lateGraceMinutes: shift.lateGraceMinutes,
        }
      : null,
    day: day ? toDayDto(day) : null,
    openSession: open ? toSessionDto(open) : null,
    openBreak: openBreak ? toBreakDto(openBreak) : null,
    liveGrossWorkSeconds: live.grossWorkSeconds,
    liveBreakSeconds: live.breakSeconds,
    liveNetWorkSeconds: live.netWorkSeconds,
    allowedActions: allowedActions(state),
  };
}

/** Just the state — for realtime hints. */
export async function currentState(employeeId: string): Promise<AttendanceState> {
  const open = await findOpenSession(prisma, employeeId);
  if (open) return open.breaks.some((item) => item.endedAt === null) ? 'ON_BREAK' : 'WORKING';
  const employee = await prisma.employee.findUnique({
    where: { id: employeeId },
    select: { organizationId: true },
  });
  if (!employee) return 'NOT_STARTED';
  return (await getToday(employee.organizationId, employeeId, clock.now())).state;
}

// ───────────────────────── own history ─────────────────────────

function resolveRange(
  query: { from?: string; to?: string },
  zone: string,
  defaults: { days: number } | null,
): { from: IsoDate | null; to: IsoDate | null } {
  let from = query.from ? toLocalDate(query.from, zone) : null;
  let to = query.to ? toLocalDate(query.to, zone) : null;
  if (defaults && !from && !to) {
    to = localDateOf(clock.now(), zone);
    from = addDays(to, -(defaults.days - 1));
  } else if (defaults && from && !to) {
    to = localDateOf(clock.now(), zone);
  } else if (defaults && !from && to) {
    from = addDays(to, -(defaults.days - 1));
  }
  if (from && to && to < from) {
    throw new ValidationError([{ path: 'to', message: 'Must not be before "from"' }]);
  }
  return { from, to };
}

const dateRangeWhere = (range: {
  from: IsoDate | null;
  to: IsoDate | null;
}): Prisma.DateTimeFilter | undefined =>
  range.from || range.to
    ? {
        ...(range.from ? { gte: isoToDbDate(range.from) } : {}),
        ...(range.to ? { lte: isoToDbDate(range.to) } : {}),
      }
    : undefined;

export async function listOwnDays(
  principal: Principal,
  query: MyAttendanceQuery,
): Promise<PaginatedResponse<AttendanceDayDto>> {
  const employeeId = requireOwnEmployeeId(principal);
  const employee = await loadEmployeeContext(prisma, principal.organizationId, employeeId);
  if (!employee) throw new NotFoundError('Employee not found');
  const range = resolveRange(query, employee.zone, { days: 30 });

  const where: Prisma.AttendanceDayWhereInput = {
    organizationId: principal.organizationId,
    employeeId,
    localWorkDate: dateRangeWhere(range),
  };
  const [days, total] = await Promise.all([
    prisma.attendanceDay.findMany({
      where,
      include: dayInclude,
      orderBy: { localWorkDate: 'desc' },
      ...toSkipTake(query),
    }),
    prisma.attendanceDay.count({ where }),
  ]);
  return paginated(days.map(toDayDto), { page: query.page, pageSize: query.pageSize, total });
}

export async function getOwnSummary(
  principal: Principal,
  query: MySummaryQuery,
): Promise<AttendanceSummaryDto> {
  const employeeId = requireOwnEmployeeId(principal);
  const employee = await prisma.employee.findFirst({
    where: { id: employeeId, organizationId: principal.organizationId },
    select: { hireDate: true, terminationDate: true },
  });
  const context = await loadEmployeeContext(prisma, principal.organizationId, employeeId);
  if (!employee || !context) throw new NotFoundError('Employee not found');

  const range = resolveRange(query, context.zone, { days: 30 });
  const from = range.from as IsoDate;
  const to = range.to as IsoDate;
  if (daysInclusive(from, to) > MAX_SUMMARY_DAYS) {
    throw new ValidationError([
      { path: 'to', message: `The range must not exceed ${MAX_SUMMARY_DAYS} days` },
    ]);
  }

  const days = await prisma.attendanceDay.findMany({
    where: {
      employeeId,
      organizationId: principal.organizationId,
      localWorkDate: dateRangeWhere(range),
      firstCheckInAt: { not: null },
    },
    orderBy: { localWorkDate: 'asc' },
  });

  // Scheduled time: assignment + work day, within employment, not beyond today.
  const today = localDateOf(clock.now(), context.zone);
  const lastScheduled = to < today ? to : today;
  const assignments = (await loadAssignments(prisma, [employeeId], from, to)).get(employeeId);
  const hired = employee.hireDate ? dbDateToIso(employee.hireDate) : null;
  const terminated = employee.terminationDate ? dbDateToIso(employee.terminationDate) : null;
  let scheduledSeconds = 0;
  for (let date = from; date <= lastScheduled; date = addDays(date, 1)) {
    if ((hired && date < hired) || (terminated && date > terminated)) continue;
    const shift = assignmentOn(assignments, date)?.shift;
    if (shift && isScheduledOn(shift, date)) scheduledSeconds += scheduledMinutes(shift) * 60;
  }

  const sum = (pick: (day: (typeof days)[number]) => number) =>
    days.reduce((total, day) => total + pick(day), 0);
  return {
    from,
    to,
    daysWorked: days.length,
    lateDays: days.filter((day) => day.isLate).length,
    grossWorkSeconds: sum((day) => day.grossWorkSeconds),
    breakSeconds: sum((day) => day.breakSeconds),
    netWorkSeconds: sum((day) => day.netWorkSeconds),
    scheduledSeconds,
    days: days.map((day) => ({
      localWorkDate: dbDateToIso(day.localWorkDate),
      netWorkSeconds: day.netWorkSeconds,
      isLate: day.isLate,
      status: day.status,
    })),
  };
}

// ───────────────────────── scoped list and detail ─────────────────────────

/** Employee-level filters shared with the reports so both always select the same people. */
export function employeeFilterWhere(filters: {
  employeeId?: string;
  departmentId?: string;
  siteId?: string;
  q?: string;
}): Prisma.EmployeeWhereInput {
  return {
    ...(filters.employeeId ? { id: filters.employeeId } : {}),
    ...(filters.departmentId ? { departmentId: filters.departmentId } : {}),
    ...(filters.siteId ? { siteId: filters.siteId } : {}),
    ...(filters.q
      ? {
          OR: [
            { firstName: { contains: filters.q, mode: 'insensitive' } },
            { lastName: { contains: filters.q, mode: 'insensitive' } },
            { employeeCode: { contains: filters.q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
}

export async function listDays(
  principal: Principal,
  query: ListAttendanceQuery,
): Promise<PaginatedResponse<AttendanceDayDto>> {
  const scope = employeeScopeWhere(principal, 'attendance:read');
  if (!scope) return paginated([], { page: query.page, pageSize: query.pageSize, total: 0 });
  const range = resolveRange(query, await organizationTimezone(prisma, principal.organizationId), null);

  const where: Prisma.AttendanceDayWhereInput = {
    organizationId: principal.organizationId,
    employee: { AND: [scope, employeeFilterWhere(query)] },
    localWorkDate: dateRangeWhere(range),
    ...(query.status ? { status: query.status } : {}),
    ...(query.isLate !== undefined ? { isLate: query.isLate } : {}),
    ...(query.flagged !== undefined ? { flaggedForReview: query.flagged } : {}),
  };
  const [days, total] = await Promise.all([
    prisma.attendanceDay.findMany({
      where,
      include: dayInclude,
      orderBy: [{ [query.sort.field]: query.sort.direction }, { localWorkDate: 'desc' }, { id: 'asc' }],
      ...toSkipTake(query),
    }),
    prisma.attendanceDay.count({ where }),
  ]);
  return paginated(days.map(toDayDto), { page: query.page, pageSize: query.pageSize, total });
}

/** Names of the users who filed the given requests (`requested_by` has no Prisma relation). */
export async function loadRequesters(
  db: DbClient,
  requests: readonly CorrectionRecord[],
): Promise<Map<string, { id: string; fullName: string }>> {
  const ids = [...new Set(requests.map((request) => request.requestedById))];
  const users = ids.length
    ? await db.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } })
    : [];
  return new Map(users.map((user) => [user.id, user]));
}

/** Full detail of a day: sessions (voided ones included), the raw event history and its corrections. */
export async function loadDayDetail(
  db: DbClient,
  organizationId: string,
  attendanceDayId: string,
): Promise<{ detail: AttendanceDayDetailDto; employeeId: string } | null> {
  const day = await db.attendanceDay.findFirst({
    where: { id: attendanceDayId, organizationId },
    include: dayWithSessionsInclude,
  });
  if (!day) return null;

  const sessionIds = day.workSessions.map((session) => session.id);
  const [events, corrections] = await Promise.all([
    db.attendanceEvent.findMany({
      // Events are append-only: a session moved to this day keeps its original events.
      where: {
        organizationId,
        OR: [
          { attendanceDayId: day.id },
          ...(sessionIds.length ? [{ workSessionId: { in: sessionIds } }] : []),
        ],
      },
      include: eventInclude,
      // In the order they were recorded: an adjustment made today about last Monday comes last.
      orderBy: [{ receivedAt: 'asc' }, { occurredAt: 'asc' }, { id: 'asc' }],
    }),
    db.correctionRequest.findMany({
      where: {
        organizationId,
        employeeId: day.employeeId,
        OR: [{ attendanceDayId: day.id }, { attendanceDayId: null, localWorkDate: day.localWorkDate }],
      },
      include: correctionInclude,
      orderBy: { createdAt: 'asc' },
    }),
  ]);
  const requesters = await loadRequesters(db, corrections);

  const detail: AttendanceDayDetailDto = {
    ...toDayDto(day),
    sessions: day.workSessions.map(toSessionDto),
    events: events.map(toEventDto),
    corrections: corrections.map((request): CorrectionRequestDto => toCorrectionDto(request, requesters)),
  };
  return { detail, employeeId: day.employeeId };
}

/** Readable by the employee themselves, or with `attendance:read` when the employee is in scope. */
export async function getDayDetail(
  principal: Principal,
  attendanceDayId: string,
): Promise<AttendanceDayDetailDto> {
  const loaded = await loadDayDetail(prisma, principal.organizationId, attendanceDayId);
  if (!loaded) throw new NotFoundError('Attendance day not found');
  const isOwn = principal.employeeId !== null && loaded.employeeId === principal.employeeId;
  const canRead =
    (isOwn && hasPermission(principal, 'attendance:self')) ||
    (await isEmployeeInScope(prisma, principal, 'attendance:read', loaded.employeeId));
  if (!canRead) throw new NotFoundError('Attendance day not found');
  return loaded.detail;
}

// ───────────────────────── admin adjustment ─────────────────────────

export async function createAdjustment(
  principal: Principal,
  body: AdjustmentBody,
): Promise<{ detail: AttendanceDayDetailDto; result: ApplyChangeResult; employeeId: string }> {
  if (!(await isEmployeeInScope(prisma, principal, 'attendance:manage', body.employeeId))) {
    throw new UnprocessableError('Employee not found', [
      { path: 'employeeId', message: 'Employee not found' },
    ]);
  }
  if (principal.employeeId === body.employeeId) {
    throw new ForbiddenError('You cannot adjust your own attendance; submit a correction request instead');
  }

  try {
    return await prisma.$transaction(async (tx) => {
      await lockEmployee(tx, body.employeeId);
      const employee = await loadEmployeeContext(tx, principal.organizationId, body.employeeId);
      if (!employee) {
        throw new UnprocessableError('Employee not found', [
          { path: 'employeeId', message: 'Employee not found' },
        ]);
      }
      const result = await applyChange(tx, {
        employee,
        change: body.change,
        reason: body.reason,
        actorUserId: principal.userId,
        now: clock.now(),
      });
      const loaded = await loadDayDetail(tx, principal.organizationId, result.attendanceDayId);
      if (!loaded) throw new NotFoundError('Attendance day not found');
      return { detail: loaded.detail, result, employeeId: employee.id };
    }, ATTENDANCE_TX);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ConflictError('The change conflicts with another open session or break of this employee');
    }
    throw error;
  }
}
