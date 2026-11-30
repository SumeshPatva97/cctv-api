import type { Prisma } from '@prisma/client';
import type { DbClient } from '../../common/db/prisma';
import { dbDateToIso, isoToDbDate, type IsoDate } from '../../common/utils/dates';
import type { RuleShift } from '../attendance/attendance.rules';
import { parseBreakPolicy } from '../shifts/shifts.rules';

/**
 * Schedule lookups shared by employees, attendance, dashboard and reports: which shift is an
 * employee assigned to on a given calendar date, and in which timezone does the employee work.
 */

export const scheduleShiftSelect = {
  id: true,
  name: true,
  startLocalTime: true,
  endLocalTime: true,
  workDays: true,
  lateGraceMinutes: true,
  breakPolicy: true,
} satisfies Prisma.ShiftSelect;

type ShiftRow = Prisma.ShiftGetPayload<{ select: typeof scheduleShiftSelect }>;

export type ScheduleShift = RuleShift & { id: string; name: string };

export function toScheduleShift(shift: ShiftRow): ScheduleShift {
  return {
    id: shift.id,
    name: shift.name,
    startLocalTime: shift.startLocalTime,
    endLocalTime: shift.endLocalTime,
    workDays: shift.workDays,
    lateGraceMinutes: shift.lateGraceMinutes,
    breakPolicy: parseBreakPolicy(shift.breakPolicy),
  };
}

export type ScheduleAssignment = {
  id: string;
  employeeId: string;
  effectiveFrom: IsoDate;
  /** Inclusive last day; null = open-ended. */
  effectiveTo: IsoDate | null;
  shift: ScheduleShift;
};

/** The employee's working timezone: the site's, falling back to the organization's. */
export function zoneOf(siteTimezone: string | null | undefined, organizationTimezone: string): string {
  return siteTimezone ?? organizationTimezone;
}

/** Assignments of the given employees that are effective on at least one day of [from, to]. */
export async function loadAssignments(
  db: DbClient,
  employeeIds: readonly string[],
  from: IsoDate,
  to: IsoDate,
): Promise<Map<string, ScheduleAssignment[]>> {
  const byEmployee = new Map<string, ScheduleAssignment[]>();
  if (employeeIds.length === 0) return byEmployee;
  const rows = await db.employeeShiftAssignment.findMany({
    where: {
      employeeId: { in: [...employeeIds] },
      effectiveFrom: { lte: isoToDbDate(to) },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: isoToDbDate(from) } }],
    },
    orderBy: { effectiveFrom: 'asc' },
    select: {
      id: true,
      employeeId: true,
      effectiveFrom: true,
      effectiveTo: true,
      shift: { select: scheduleShiftSelect },
    },
  });
  for (const row of rows) {
    const list = byEmployee.get(row.employeeId) ?? [];
    list.push({
      id: row.id,
      employeeId: row.employeeId,
      effectiveFrom: dbDateToIso(row.effectiveFrom),
      effectiveTo: row.effectiveTo ? dbDateToIso(row.effectiveTo) : null,
      shift: toScheduleShift(row.shift),
    });
    byEmployee.set(row.employeeId, list);
  }
  return byEmployee;
}

/** The assignment in effect on a calendar date (ISO date strings compare lexicographically). */
export function assignmentOn(
  assignments: readonly ScheduleAssignment[] | undefined,
  date: IsoDate,
): ScheduleAssignment | null {
  if (!assignments) return null;
  return (
    assignments.find(
      (assignment) =>
        assignment.effectiveFrom <= date &&
        (assignment.effectiveTo === null || assignment.effectiveTo >= date),
    ) ?? null
  );
}
