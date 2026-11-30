import type { Break, Prisma, WorkSession } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import { ConflictError, UnprocessableError } from '../../common/errors';
import { dbDateToIso, type IsoDate } from '../../common/utils/dates';
import { ensureDay, recalculateDay, resolveWorkDateFor } from './attendance.engine';
import { sessionInclude, type EmployeeContext, type SessionRecord } from './attendance.repository';
import {
  validateBreakChange,
  validateSessionChange,
  type Interval,
  type RuleViolation,
} from './attendance.rules';
import type { CorrectionChange } from './attendance.schema';

/**
 * The single "apply change" service behind BOTH admin adjustments and approved correction
 * requests (docs/API-CONTRACT.md §6). It never deletes or rewrites history:
 *   - sessions and breaks are edited or voided in place (they are derived, maintained records),
 *   - an `ADMIN_ADJUSTMENT` attendance event with `{ type, reason, before, after }` is APPENDED,
 *   - every affected day is recalculated from its sessions (a change can move a session to
 *     another work date) and marked `hasAdjustments`,
 *   - an audit row is written — all in the caller's transaction.
 *
 * `planChange` validates without writing (used when an employee submits a request);
 * `applyChange` = plan + write. The caller must hold the employee lock.
 */

type Tx = Prisma.TransactionClient;

type SessionSnapshot = {
  workSessionId: string;
  localWorkDate: IsoDate;
  startedAt: string;
  endedAt: string | null;
  voidedAt: string | null;
};
type BreakSnapshot = {
  breakId: string;
  workSessionId: string;
  breakType: string;
  startedAt: string;
  endedAt: string | null;
};

export type ChangePlan =
  | { type: 'ADD_SESSION'; startedAt: Date; endedAt: Date; workDate: IsoDate }
  | {
      type: 'EDIT_SESSION';
      session: SessionRecord;
      currentWorkDate: IsoDate;
      startedAt: Date;
      endedAt: Date | null;
      workDate: IsoDate;
      /** An open break that the new session end closes. */
      closeBreakId: string | null;
    }
  | { type: 'VOID_SESSION'; session: SessionRecord; currentWorkDate: IsoDate }
  | {
      type: 'EDIT_BREAK';
      target: Break;
      session: SessionRecord;
      currentWorkDate: IsoDate;
      startedAt: Date;
      endedAt: Date | null;
    };

/** OVERLAP → 409 CONFLICT; every other rule → 422 UNPROCESSABLE. */
function throwViolations(violations: RuleViolation[]): void {
  if (violations.length === 0) return;
  const details = violations.map(({ path, message }) => ({ path, message }));
  const first = violations[0] as RuleViolation;
  if (violations.every((violation) => violation.code === 'OVERLAP'))
    throw new ConflictError(first.message, details);
  throw new UnprocessableError(first.message, details);
}

const notFound = (path: string, what: string) =>
  new UnprocessableError(`${what} not found`, [{ path, message: `${what} not found for this employee` }]);

async function loadSession(tx: Tx, employee: EmployeeContext, workSessionId: string, path: string) {
  const session = await tx.workSession.findFirst({
    where: { id: workSessionId, employeeId: employee.id, organizationId: employee.organizationId },
    include: { ...sessionInclude, attendanceDay: { select: { localWorkDate: true } } },
  });
  if (!session) throw notFound(path, 'Work session');
  if (session.voidedAt !== null) {
    throw new UnprocessableError('A voided work session cannot be changed', [
      { path, message: 'The work session has been voided' },
    ]);
  }
  return session;
}

/** Other non-voided sessions of the employee as intervals (an open session extends to infinity). */
async function otherSessionIntervals(
  tx: Tx,
  employeeId: string,
  excludeId: string | null,
): Promise<Interval[]> {
  const sessions = await tx.workSession.findMany({
    where: { employeeId, voidedAt: null, ...(excludeId ? { id: { not: excludeId } } : {}) },
    select: { startedAt: true, endedAt: true },
  });
  return sessions.map((session) => ({ start: session.startedAt, end: session.endedAt }));
}

/** Validates a change against the current data. Throws 422 / 409; writes nothing. */
export async function planChange(
  tx: Tx,
  employee: EmployeeContext,
  change: CorrectionChange,
  now: Date,
): Promise<ChangePlan> {
  switch (change.type) {
    case 'ADD_SESSION': {
      const startedAt = new Date(change.startedAt);
      const endedAt = new Date(change.endedAt);
      throwViolations(
        validateSessionChange({
          session: { start: startedAt, end: endedAt },
          otherSessions: await otherSessionIntervals(tx, employee.id, null),
          breaks: [],
          now,
        }),
      );
      const { workDate } = await resolveWorkDateFor(tx, employee, startedAt);
      return { type: 'ADD_SESSION', startedAt, endedAt, workDate };
    }

    case 'EDIT_SESSION': {
      const session = await loadSession(tx, employee, change.workSessionId, 'change.workSessionId');
      const startedAt = change.startedAt ? new Date(change.startedAt) : session.startedAt;
      const endedAt = change.endedAt ? new Date(change.endedAt) : session.endedAt;
      const openBreak = session.breaks.find((item) => item.endedAt === null) ?? null;
      const closesBreak = openBreak !== null && endedAt !== null;
      throwViolations(
        validateSessionChange({
          session: { start: startedAt, end: endedAt },
          otherSessions: await otherSessionIntervals(tx, employee.id, session.id),
          breaks: session.breaks.map((item) => ({
            start: item.startedAt,
            end: item.endedAt ?? (closesBreak ? endedAt : null),
          })),
          now,
        }),
      );
      const { workDate } = await resolveWorkDateFor(tx, employee, startedAt);
      return {
        type: 'EDIT_SESSION',
        session,
        currentWorkDate: dbDateToIso(session.attendanceDay.localWorkDate),
        startedAt,
        endedAt,
        workDate,
        closeBreakId: closesBreak ? openBreak.id : null,
      };
    }

    case 'VOID_SESSION': {
      const session = await loadSession(tx, employee, change.workSessionId, 'change.workSessionId');
      return {
        type: 'VOID_SESSION',
        session,
        currentWorkDate: dbDateToIso(session.attendanceDay.localWorkDate),
      };
    }

    case 'EDIT_BREAK': {
      const target = await tx.break.findFirst({
        where: { id: change.breakId, employeeId: employee.id, organizationId: employee.organizationId },
      });
      if (!target) throw notFound('change.breakId', 'Break');
      const session = await loadSession(tx, employee, target.workSessionId, 'change.breakId');
      const startedAt = change.startedAt ? new Date(change.startedAt) : target.startedAt;
      const endedAt = change.endedAt ? new Date(change.endedAt) : target.endedAt;
      throwViolations(
        validateBreakChange({
          breakInterval: { start: startedAt, end: endedAt },
          session: { start: session.startedAt, end: session.endedAt },
          otherBreaks: session.breaks
            .filter((item) => item.id !== target.id)
            .map((item) => ({ start: item.startedAt, end: item.endedAt })),
          now,
        }),
      );
      return {
        type: 'EDIT_BREAK',
        target,
        session,
        currentWorkDate: dbDateToIso(session.attendanceDay.localWorkDate),
        startedAt,
        endedAt,
      };
    }
  }
}

/** The work date a change refers to before it is applied (used to file correction requests). */
export function planWorkDate(plan: ChangePlan): IsoDate {
  return plan.type === 'ADD_SESSION' ? plan.workDate : plan.currentWorkDate;
}

/** The existing attendance day a change refers to, if any. */
export function planDayId(plan: ChangePlan): string | null {
  return plan.type === 'ADD_SESSION' ? null : plan.session.attendanceDayId;
}

const iso = (value: Date | null) => (value ? value.toISOString() : null);

const sessionSnapshot = (session: WorkSession, localWorkDate: IsoDate): SessionSnapshot => ({
  workSessionId: session.id,
  localWorkDate,
  startedAt: session.startedAt.toISOString(),
  endedAt: iso(session.endedAt),
  voidedAt: iso(session.voidedAt),
});

const breakSnapshot = (item: Break): BreakSnapshot => ({
  breakId: item.id,
  workSessionId: item.workSessionId,
  breakType: item.breakType,
  startedAt: item.startedAt.toISOString(),
  endedAt: iso(item.endedAt),
});

export type ApplyChangeInput = {
  employee: EmployeeContext;
  change: CorrectionChange;
  reason: string;
  /** The administrator or reviewer applying the change. */
  actorUserId: string;
  now: Date;
  correctionRequestId?: string | null;
};

export type ApplyChangeResult = {
  /** The day that now holds the changed session. */
  attendanceDayId: string;
  /** Every day whose totals were recalculated. */
  affectedDayIds: string[];
  eventId: string;
};

export async function applyChange(tx: Tx, input: ApplyChangeInput): Promise<ApplyChangeResult> {
  const { employee, change, now } = input;
  const plan = await planChange(tx, employee, change, now);

  let dayId: string;
  let workSessionId: string;
  let siteId: string | null;
  let occurredAt: Date;
  let before: SessionSnapshot | BreakSnapshot | null;
  let after: SessionSnapshot | BreakSnapshot;
  const affected = new Set<string>();

  switch (plan.type) {
    case 'ADD_SESSION': {
      const { assignment } = await resolveWorkDateFor(tx, employee, plan.startedAt);
      const day = await ensureDay(tx, employee, plan.workDate, assignment);
      const session = await tx.workSession.create({
        data: {
          organizationId: employee.organizationId,
          employeeId: employee.id,
          attendanceDayId: day.id,
          startedAt: plan.startedAt,
          endedAt: plan.endedAt,
          siteId: employee.siteId,
          source: 'ADMIN_MANUAL',
        },
      });
      dayId = day.id;
      workSessionId = session.id;
      siteId = session.siteId;
      occurredAt = plan.startedAt;
      before = null;
      after = sessionSnapshot(session, plan.workDate);
      affected.add(day.id);
      break;
    }

    case 'EDIT_SESSION': {
      before = sessionSnapshot(plan.session, plan.currentWorkDate);
      affected.add(plan.session.attendanceDayId);
      let targetDayId = plan.session.attendanceDayId;
      if (plan.workDate !== plan.currentWorkDate) {
        // The new start belongs to another work date: move the session to that day.
        const { assignment } = await resolveWorkDateFor(tx, employee, plan.startedAt);
        targetDayId = (await ensureDay(tx, employee, plan.workDate, assignment)).id;
        affected.add(targetDayId);
      }
      if (plan.closeBreakId) {
        await tx.break.update({ where: { id: plan.closeBreakId }, data: { endedAt: plan.endedAt } });
      }
      const session = await tx.workSession.update({
        where: { id: plan.session.id },
        data: { startedAt: plan.startedAt, endedAt: plan.endedAt, attendanceDayId: targetDayId },
      });
      dayId = targetDayId;
      workSessionId = session.id;
      siteId = session.siteId;
      occurredAt = plan.startedAt;
      after = sessionSnapshot(session, plan.workDate);
      break;
    }

    case 'VOID_SESSION': {
      before = sessionSnapshot(plan.session, plan.currentWorkDate);
      // A break still running in the voided session is closed so nothing stays "open" in it.
      await tx.break.updateMany({
        where: { workSessionId: plan.session.id, endedAt: null },
        data: { endedAt: now },
      });
      const session = await tx.workSession.update({
        where: { id: plan.session.id },
        data: { voidedAt: now },
      });
      dayId = session.attendanceDayId;
      workSessionId = session.id;
      siteId = session.siteId;
      occurredAt = session.startedAt;
      after = sessionSnapshot(session, plan.currentWorkDate);
      affected.add(dayId);
      break;
    }

    case 'EDIT_BREAK': {
      before = breakSnapshot(plan.target);
      const updated = await tx.break.update({
        where: { id: plan.target.id },
        data: { startedAt: plan.startedAt, endedAt: plan.endedAt },
      });
      dayId = plan.session.attendanceDayId;
      workSessionId = plan.session.id;
      siteId = plan.session.siteId;
      occurredAt = plan.startedAt;
      after = breakSnapshot(updated);
      affected.add(dayId);
      break;
    }
  }

  const metadata = {
    type: plan.type,
    reason: input.reason,
    before,
    after,
    ...(input.correctionRequestId ? { correctionRequestId: input.correctionRequestId } : {}),
  };
  const event = await tx.attendanceEvent.create({
    data: {
      organizationId: employee.organizationId,
      employeeId: employee.id,
      attendanceDayId: dayId,
      workSessionId,
      eventType: 'ADMIN_ADJUSTMENT',
      // The corrected time is the authoritative event time of an adjustment.
      occurredAt,
      receivedAt: now,
      source: 'ADMIN_MANUAL',
      siteId,
      actorUserId: input.actorUserId,
      note: input.reason,
      metadata,
      correctionRequestId: input.correctionRequestId ?? null,
    },
  });

  for (const affectedDayId of affected) {
    await recalculateDay(tx, affectedDayId, { hasAdjustments: true, clearFlags: true });
  }

  await audit.record(
    { tx, organizationId: employee.organizationId, actorUserId: input.actorUserId },
    {
      action: 'attendance.adjusted',
      entityType: 'attendance_day',
      entityId: dayId,
      metadata: { employeeId: employee.id, ...metadata, affectedDayIds: [...affected], eventId: event.id },
    },
  );

  return { attendanceDayId: dayId, affectedDayIds: [...affected], eventId: event.id };
}
