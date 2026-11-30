import type { AttendanceDay, AttendanceSource, BreakType, Prisma } from '@prisma/client';
import { isUniqueViolation, prisma } from '../../common/db/prisma';
import {
  ForbiddenError,
  InvalidStateTransitionError,
  NotFoundError,
  UnprocessableError,
} from '../../common/errors';
import { addDays, dbDateToIso, isoToDbDate, type IsoDate } from '../../common/utils/dates';
import {
  assignmentOn,
  loadAssignments,
  toScheduleShift,
  type ScheduleAssignment,
} from '../employees/employees.schedule';
import {
  ATTENDANCE_TX,
  dayWithSessionsInclude,
  findOpenSession,
  loadEmployeeContext,
  lockEmployee,
  type EmployeeContext,
} from './attendance.repository';
import {
  clockSkewToFlag,
  computeDayTotals,
  isLongSession,
  mergeFlagReason,
  resolveWorkDate,
  transitionError,
  type AttendanceAction,
  type AttendanceState,
} from './attendance.rules';

/**
 * The attendance write engine. Every employee action runs in ONE transaction that first locks
 * the employee row, then re-reads the state, applies the transition, appends the raw event and
 * recomputes the day totals with `recalculateDay` — the single function every write path uses
 * (actions here, corrections and admin adjustments in attendance.changes.ts, the demo seed).
 *
 * The instant of an action (`at`) is always supplied by the caller: the HTTP layer passes the
 * server clock, the seed passes historical instants. Client-reported time is context only.
 */

type Tx = Prisma.TransactionClient;

// ───────────────────────── day maintenance ─────────────────────────

/** The work date `at` belongs to for this employee, and the assignment in effect on it. */
export async function resolveWorkDateFor(
  tx: Tx,
  employee: EmployeeContext,
  at: Date,
): Promise<{ workDate: IsoDate; assignment: ScheduleAssignment | null }> {
  // One query covers every calendar date the instant can map to, whatever the zone.
  const around = at.toISOString().slice(0, 10);
  const assignments = (await loadAssignments(tx, [employee.id], addDays(around, -3), addDays(around, 2))).get(
    employee.id,
  );
  const workDate = resolveWorkDate({
    at,
    zone: employee.zone,
    shiftOn: (date) => assignmentOn(assignments, date)?.shift ?? null,
  });
  return { workDate, assignment: assignmentOn(assignments, workDate) };
}

/**
 * Finds or opens the attendance day. A new day snapshots the employee's timezone and the shift
 * assigned on that date (null when no assignment exists).
 */
export async function ensureDay(
  tx: Tx,
  employee: EmployeeContext,
  workDate: IsoDate,
  assignment: ScheduleAssignment | null,
): Promise<AttendanceDay> {
  const localWorkDate = isoToDbDate(workDate);
  const existing = await tx.attendanceDay.findUnique({
    where: { employeeId_localWorkDate: { employeeId: employee.id, localWorkDate } },
  });
  if (existing) return existing;
  return tx.attendanceDay.create({
    data: {
      organizationId: employee.organizationId,
      employeeId: employee.id,
      localWorkDate,
      timezone: employee.zone,
      shiftId: assignment?.shift.id ?? null,
    },
  });
}

export type RecalculateOptions = {
  /** Reasons to add to the day's review flag. */
  addFlags?: string[];
  /** A human reviewed the day (adjustment / approved correction): clear its review flag. */
  clearFlags?: boolean;
  /** Mark that the day was changed by an adjustment. */
  hasAdjustments?: boolean;
};

/**
 * Recomputes the stored totals of a day from its sessions and breaks. This is the ONLY place
 * that writes the derived columns of attendance_days.
 */
export async function recalculateDay(
  tx: Tx,
  dayId: string,
  options: RecalculateOptions = {},
): Promise<AttendanceDay> {
  const day = await tx.attendanceDay.findUniqueOrThrow({
    where: { id: dayId },
    include: dayWithSessionsInclude,
  });
  const totals = computeDayTotals({
    sessions: day.workSessions,
    shift: day.shift ? toScheduleShift(day.shift) : null,
    workDate: dbDateToIso(day.localWorkDate),
    zone: day.timezone,
  });

  let flaggedForReview = day.flaggedForReview;
  let flagReason = day.flagReason;
  if (options.clearFlags) {
    flaggedForReview = false;
    flagReason = null;
  }
  for (const reason of options.addFlags ?? []) {
    flaggedForReview = true;
    flagReason = mergeFlagReason(flagReason, reason);
  }

  return tx.attendanceDay.update({
    where: { id: day.id },
    data: {
      ...totals,
      flaggedForReview,
      flagReason,
      ...(options.hasAdjustments ? { hasAdjustments: true } : {}),
    },
  });
}

// ───────────────────────── employee actions ─────────────────────────

export type ActionInput = {
  organizationId: string;
  employeeId: string;
  /** The acting user (the employee's own login for self-service actions). */
  actorUserId: string | null;
  /** Authoritative instant of the action. */
  at: Date;
  /** Client-reported time — stored for context and compared for clock skew, never trusted. */
  clientTime?: Date | null;
  note?: string | null;
  idempotencyKey?: string | null;
  source?: AttendanceSource;
};

export type ActionResult = { employeeId: string; attendanceDayId: string };

const minutes = (seconds: number) => Math.round(seconds / 60);

function skewFlags(input: ActionInput, action: string): string[] {
  const skew = clockSkewToFlag(input.clientTime, input.at);
  return skew === null ? [] : [`Client clock differed from server time by ${minutes(skew)} min at ${action}`];
}

async function requireActiveEmployee(tx: Tx, input: ActionInput): Promise<EmployeeContext> {
  const employee = await loadEmployeeContext(tx, input.organizationId, input.employeeId);
  if (!employee) throw new NotFoundError('Employee not found');
  if (employee.status !== 'ACTIVE') {
    throw new ForbiddenError('Attendance cannot be recorded because this employee record is not active');
  }
  return employee;
}

function assertTransition(state: AttendanceState, action: AttendanceAction): void {
  const error = transitionError(state, action);
  if (error) throw new InvalidStateTransitionError(error);
}

/**
 * Runs one action in a transaction holding the employee lock. Losing a race against the
 * partial unique indexes (the database backstop) is reported as an invalid transition, never
 * as a server error.
 */
async function runAction<T>(employeeId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction(async (tx) => {
      await lockEmployee(tx, employeeId);
      return work(tx);
    }, ATTENDANCE_TX);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new InvalidStateTransitionError(
        'This action conflicts with another attendance action; please refresh',
      );
    }
    throw error;
  }
}

const eventBase = (input: ActionInput, employee: EmployeeContext) => ({
  organizationId: employee.organizationId,
  employeeId: employee.id,
  occurredAt: input.at,
  receivedAt: input.at,
  clientReportedAt: input.clientTime ?? null,
  source: input.source ?? ('EMPLOYEE_MANUAL' as const),
  actorUserId: input.actorUserId,
  idempotencyKey: input.idempotencyKey ?? null,
  note: input.note ?? null,
});

export function checkIn(input: ActionInput & { siteId?: string | null }): Promise<ActionResult> {
  return runAction(input.employeeId, async (tx) => {
    const employee = await requireActiveEmployee(tx, input);
    const open = await findOpenSession(tx, employee.id);
    if (open) {
      assertTransition(
        open.breaks.some((item) => item.endedAt === null) ? 'ON_BREAK' : 'WORKING',
        'CHECK_IN',
      );
    }

    let siteId = employee.siteId;
    if (input.siteId) {
      const site = await tx.site.findFirst({
        where: { id: input.siteId, organizationId: employee.organizationId, status: 'ACTIVE' },
        select: { id: true },
      });
      if (!site)
        throw new UnprocessableError('Site not found', [{ path: 'siteId', message: 'Site not found' }]);
      siteId = site.id;
    }

    const { workDate, assignment } = await resolveWorkDateFor(tx, employee, input.at);
    const day = await ensureDay(tx, employee, workDate, assignment);
    const session = await tx.workSession.create({
      data: {
        organizationId: employee.organizationId,
        employeeId: employee.id,
        attendanceDayId: day.id,
        startedAt: input.at,
        siteId,
        source: input.source ?? 'EMPLOYEE_MANUAL',
      },
    });
    await tx.attendanceEvent.create({
      data: {
        ...eventBase(input, employee),
        attendanceDayId: day.id,
        workSessionId: session.id,
        eventType: 'CHECK_IN',
        siteId,
      },
    });
    await recalculateDay(tx, day.id, { addFlags: skewFlags(input, 'check-in') });
    return { employeeId: employee.id, attendanceDayId: day.id };
  });
}

export function checkOut(input: ActionInput): Promise<ActionResult> {
  return runAction(input.employeeId, async (tx) => {
    const employee = await requireActiveEmployee(tx, input);
    const open = await findOpenSession(tx, employee.id);
    if (!open) throw new InvalidStateTransitionError(transitionError('NOT_STARTED', 'CHECK_OUT') as string);
    if (input.at.getTime() < open.startedAt.getTime()) {
      throw new InvalidStateTransitionError('Check-out cannot be earlier than the check-in');
    }

    const flags = skewFlags(input, 'check-out');
    const openBreak = open.breaks.find((item) => item.endedAt === null);
    if (openBreak) {
      // Checking out while on a break ends the break at the same instant — and says so.
      await tx.break.update({ where: { id: openBreak.id }, data: { endedAt: input.at } });
      await tx.attendanceEvent.create({
        data: {
          ...eventBase(input, employee),
          source: 'SYSTEM',
          idempotencyKey: null,
          note: 'Break ended automatically at check-out',
          clientReportedAt: null,
          attendanceDayId: open.attendanceDayId,
          workSessionId: open.id,
          eventType: 'BREAK_END',
          siteId: open.siteId,
          metadata: { breakId: openBreak.id, breakType: openBreak.breakType, automatic: true },
        },
      });
      flags.push('Checked out while on a break; the break was ended automatically');
    }

    await tx.workSession.update({ where: { id: open.id }, data: { endedAt: input.at } });
    await tx.attendanceEvent.create({
      data: {
        ...eventBase(input, employee),
        attendanceDayId: open.attendanceDayId,
        workSessionId: open.id,
        eventType: 'CHECK_OUT',
        siteId: open.siteId,
      },
    });
    if (isLongSession(open.startedAt, input.at)) flags.push('Work session longer than 16 hours');

    await recalculateDay(tx, open.attendanceDayId, { addFlags: flags });
    return { employeeId: employee.id, attendanceDayId: open.attendanceDayId };
  });
}

export function startBreak(input: ActionInput & { breakType?: BreakType }): Promise<ActionResult> {
  return runAction(input.employeeId, async (tx) => {
    const employee = await requireActiveEmployee(tx, input);
    const open = await findOpenSession(tx, employee.id);
    if (!open) throw new InvalidStateTransitionError(transitionError('NOT_STARTED', 'BREAK_START') as string);
    if (open.breaks.some((item) => item.endedAt === null)) assertTransition('ON_BREAK', 'BREAK_START');
    if (input.at.getTime() < open.startedAt.getTime()) {
      throw new InvalidStateTransitionError('A break cannot start before the check-in');
    }

    const breakType = input.breakType ?? 'REST';
    const created = await tx.break.create({
      data: {
        organizationId: employee.organizationId,
        workSessionId: open.id,
        employeeId: employee.id,
        breakType,
        startedAt: input.at,
      },
    });
    await tx.attendanceEvent.create({
      data: {
        ...eventBase(input, employee),
        attendanceDayId: open.attendanceDayId,
        workSessionId: open.id,
        eventType: 'BREAK_START',
        siteId: open.siteId,
        metadata: { breakId: created.id, breakType },
      },
    });
    await recalculateDay(tx, open.attendanceDayId, { addFlags: skewFlags(input, 'break start') });
    return { employeeId: employee.id, attendanceDayId: open.attendanceDayId };
  });
}

export function endBreak(input: ActionInput): Promise<ActionResult> {
  return runAction(input.employeeId, async (tx) => {
    const employee = await requireActiveEmployee(tx, input);
    const open = await findOpenSession(tx, employee.id);
    const openBreak = open?.breaks.find((item) => item.endedAt === null);
    if (!open || !openBreak) {
      throw new InvalidStateTransitionError(
        transitionError(open ? 'WORKING' : 'NOT_STARTED', 'BREAK_END') as string,
      );
    }
    if (input.at.getTime() < openBreak.startedAt.getTime()) {
      throw new InvalidStateTransitionError('A break cannot end before it started');
    }

    await tx.break.update({ where: { id: openBreak.id }, data: { endedAt: input.at } });
    await tx.attendanceEvent.create({
      data: {
        ...eventBase(input, employee),
        attendanceDayId: open.attendanceDayId,
        workSessionId: open.id,
        eventType: 'BREAK_END',
        siteId: open.siteId,
        metadata: { breakId: openBreak.id, breakType: openBreak.breakType },
      },
    });
    await recalculateDay(tx, open.attendanceDayId, { addFlags: skewFlags(input, 'break end') });
    return { employeeId: employee.id, attendanceDayId: open.attendanceDayId };
  });
}
