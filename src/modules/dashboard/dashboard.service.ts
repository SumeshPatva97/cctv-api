import { hasPermission, type Principal } from '../../common/auth/principal';
import { cameraScopeWhere, employeeScopeWhere } from '../../common/auth/scope';
import { prisma } from '../../common/db/prisma';
import { clock } from '../../common/utils/clock';
import { addDays, dbDateToIso, isoToDbDate, localDateOf, type IsoDate } from '../../common/utils/dates';
import { absentRows, dailyCounts, type ReportScope } from '../reports/reports.sql';
import type { DashboardSummaryDto } from './dashboard.schema';

const TREND_DAYS = 14;
const MAX_EXCEPTIONS = 20;
const RECENT_ACTIVITY = 10;

type Attendance = NonNullable<DashboardSummaryDto['attendance']>;
type Exception = NonNullable<DashboardSummaryDto['exceptions']>[number];

/**
 * Attendance sections. Uses the same set-based queries as the reports (reports.sql.ts), limited
 * to the employees inside the caller's `attendance:read` scope.
 */
async function attendanceSections(
  principal: Principal,
  date: IsoDate,
  now: Date,
): Promise<Pick<DashboardSummaryDto, 'attendance' | 'trend' | 'exceptions'>> {
  const scopeWhere = employeeScopeWhere(principal, 'attendance:read');
  const employees = scopeWhere
    ? await prisma.employee.findMany({ where: scopeWhere, select: { id: true, status: true } })
    : [];
  const employeeIds = employees.map((employee) => employee.id);
  const scope: ReportScope = {
    organizationId: principal.organizationId,
    employeeIds,
    from: addDays(date, -(TREND_DAYS - 1)),
    to: date,
    now,
  };
  const dayScope: ReportScope = { ...scope, from: date };
  const dbDate = isoToDbDate(date);

  const [counts, days, absentees, staleOpenDays] = await Promise.all([
    dailyCounts(prisma, scope),
    prisma.attendanceDay.findMany({
      where: {
        organizationId: principal.organizationId,
        employeeId: { in: employeeIds },
        localWorkDate: dbDate,
      },
      select: {
        id: true,
        employeeId: true,
        status: true,
        isLate: true,
        lateMinutes: true,
        firstCheckInAt: true,
        flaggedForReview: true,
        flagReason: true,
        employee: { select: { firstName: true, lastName: true } },
        workSessions: {
          where: { endedAt: null, voidedAt: null },
          select: { breaks: { where: { endedAt: null }, select: { id: true } } },
        },
      },
      orderBy: [{ lateMinutes: 'desc' }, { id: 'asc' }],
    }),
    absentRows(prisma, dayScope, MAX_EXCEPTIONS),
    // Sessions still open from an earlier work date: a check-out was almost certainly forgotten.
    prisma.attendanceDay.findMany({
      where: {
        organizationId: principal.organizationId,
        employeeId: { in: employeeIds },
        status: 'IN_PROGRESS',
        localWorkDate: { lt: dbDate },
      },
      select: {
        id: true,
        employeeId: true,
        localWorkDate: true,
        employee: { select: { firstName: true, lastName: true } },
      },
      orderBy: { localWorkDate: 'asc' },
      take: MAX_EXCEPTIONS,
    }),
  ]);

  const today = counts.find((row) => dbDateToIso(row.work_date) === date);
  const attended = days.filter((day) => day.firstCheckInAt !== null);
  const onBreak = attended.filter((day) =>
    day.workSessions.some((session) => session.breaks.length > 0),
  ).length;
  const inProgress = attended.filter((day) => day.status === 'IN_PROGRESS').length;
  const attendance: Attendance = {
    scheduled: today?.scheduled ?? 0,
    present: attended.length,
    absent: today?.absent ?? 0,
    late: attended.filter((day) => day.isLate).length,
    onBreak,
    working: inProgress - onBreak,
    completed: attended.length - inProgress,
    activeEmployees: employees.filter((employee) => employee.status === 'ACTIVE').length,
  };

  const name = (person: { firstName: string; lastName: string }) => `${person.firstName} ${person.lastName}`;
  const exceptions: Exception[] = [
    ...staleOpenDays.map((day): Exception => ({
      attendanceDayId: day.id,
      employeeId: day.employeeId,
      employeeName: name(day.employee),
      type: 'MISSING_CHECK_OUT',
      detail: `Work session open since ${dbDateToIso(day.localWorkDate)}`,
    })),
    ...days
      .filter((day) => day.flaggedForReview)
      .map((day): Exception => ({
        attendanceDayId: day.id,
        employeeId: day.employeeId,
        employeeName: name(day.employee),
        type: 'FLAGGED',
        detail: day.flagReason ?? 'Flagged for review',
      })),
    ...absentees.map((row): Exception => ({
      attendanceDayId: null,
      employeeId: row.employee_id,
      employeeName: `${row.first_name} ${row.last_name}`,
      type: 'ABSENT',
      detail: `No check-in for ${row.shift_name} (starts ${row.start_local_time})`,
    })),
    ...attended
      .filter((day) => day.isLate)
      .map((day): Exception => ({
        attendanceDayId: day.id,
        employeeId: day.employeeId,
        employeeName: name(day.employee),
        type: 'LATE',
        detail: `Checked in ${day.lateMinutes} min after shift start`,
      })),
  ].slice(0, MAX_EXCEPTIONS);

  return {
    attendance,
    trend: counts.map((row) => ({
      date: dbDateToIso(row.work_date),
      present: row.present,
      late: row.late,
      absent: row.absent,
    })),
    exceptions,
  };
}

/** Camera counts straight from the registry table, limited by the caller's camera scope. */
async function cameraSection(principal: Principal): Promise<DashboardSummaryDto['cameras']> {
  const where = cameraScopeWhere(principal, 'cameras:read');
  if (!where) return null;
  const groups = await prisma.camera.groupBy({ by: ['status'], where, _count: { _all: true } });
  const count = (...statuses: string[]) =>
    groups
      .filter((group) => statuses.includes(group.status))
      .reduce((sum, group) => sum + group._count._all, 0);
  return {
    total: groups.reduce((sum, group) => sum + group._count._all, 0),
    online: count('ONLINE'),
    offline: count('OFFLINE'),
    error: count('ERROR'),
    disabled: count('DISABLED'),
    pending: count('PENDING', 'CONFIGURING'),
  };
}

async function pendingCorrections(principal: Principal): Promise<number | null> {
  if (!hasPermission(principal, 'corrections:review')) return null;
  const scope = employeeScopeWhere(principal, 'corrections:review');
  if (!scope) return 0;
  return prisma.correctionRequest.count({
    where: {
      organizationId: principal.organizationId,
      status: 'PENDING',
      // The reviewer's own requests are not theirs to review.
      employee: { AND: [scope, ...(principal.employeeId ? [{ id: { not: principal.employeeId } }] : [])] },
    },
  });
}

async function recentActivity(principal: Principal): Promise<DashboardSummaryDto['recentActivity']> {
  if (!hasPermission(principal, 'audit:read', { organizationWide: true })) return null;
  const rows = await prisma.auditLog.findMany({
    where: { organizationId: principal.organizationId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: RECENT_ACTIVITY,
    select: {
      id: true,
      action: true,
      entityType: true,
      entityId: true,
      createdAt: true,
      actor: { select: { fullName: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    actorName: row.actor?.fullName ?? null,
    createdAt: row.createdAt.toISOString(),
  }));
}

/** Every section is filtered by its own permission; a section the caller may not see is null. */
export async function getSummary(
  principal: Principal,
  requestedDate: IsoDate | undefined,
): Promise<DashboardSummaryDto> {
  const organization = await prisma.organization.findUniqueOrThrow({
    where: { id: principal.organizationId },
    select: { timezone: true },
  });
  const now = clock.now();
  const date = requestedDate ?? localDateOf(now, organization.timezone);

  const [attendance, cameras, pending, activity] = await Promise.all([
    hasPermission(principal, 'attendance:read')
      ? attendanceSections(principal, date, now)
      : { attendance: null, trend: null, exceptions: null },
    cameraSection(principal),
    pendingCorrections(principal),
    recentActivity(principal),
  ]);

  return {
    date,
    timezone: organization.timezone,
    generatedAt: now.toISOString(),
    ...attendance,
    cameras,
    pendingCorrections: pending,
    recentActivity: activity,
  };
}
