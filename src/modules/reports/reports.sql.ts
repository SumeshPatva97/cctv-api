import { Prisma } from '@prisma/client';
import type { DbClient } from '../../common/db/prisma';
import type { IsoDate } from '../../common/utils/dates';

/**
 * Set-based attendance reporting. One CTE chain builds, for a set of employees and a date
 * range, the "report rows" that every report and the dashboard share — so their numbers can
 * only agree with each other and with `GET /attendance`:
 *
 *   attended  an attendance day with a first check-in (a day whose sessions were all voided or
 *             moved away has none and does not count as attended)
 *   scheduled the employee has a shift assignment effective on the date, the date is one of
 *             the shift's work days, and it lies within hire/termination dates. Only ACTIVE
 *             employees — and TERMINATED ones up to their termination date — are scheduled.
 *   ABSENT    scheduled, not attended, and shift start + grace has passed (`due_at <= now`).
 *             Future dates and shifts that have not started yet are never absent.
 *   LATE / IN_PROGRESS / PRESENT   attended; LATE wins over IN_PROGRESS (lateness is known
 *             from the first check-in). "present" counts therefore INCLUDE late days.
 *
 * No per-employee or per-day queries: a `generate_series` calendar is joined to assignments.
 * All values are bound parameters.
 */

export type ReportScope = {
  organizationId: string;
  /** Employees in the caller's scope after employee-level filters. */
  employeeIds: readonly string[];
  from: IsoDate;
  to: IsoDate;
  /** "Now" for the absent rule (injected clock). */
  now: Date;
};

export type RowStatus = 'PRESENT' | 'LATE' | 'ABSENT' | 'IN_PROGRESS';
export type StatusFilter = 'PRESENT' | 'LATE' | 'ABSENT';

function baseCtes(scope: ReportScope): Prisma.Sql {
  const ids = [...scope.employeeIds];
  return Prisma.sql`
    WITH emp AS (
      SELECT e.id, e.employee_code, e.first_name, e.last_name, e.status, e.hire_date, e.termination_date,
             d.name AS department_name, COALESCE(s.timezone, o.timezone) AS tz
      FROM employees e
      JOIN organizations o ON o.id = e.organization_id
      LEFT JOIN sites s ON s.id = e.site_id
      LEFT JOIN departments d ON d.id = e.department_id
      WHERE e.organization_id = ${scope.organizationId}::uuid AND e.id = ANY(${ids}::uuid[])
    ),
    cal AS (
      SELECT generate_series(${scope.from}::date, ${scope.to}::date, interval '1 day')::date AS d
    ),
    scheduled AS (
      SELECT emp.id AS employee_id, cal.d AS work_date, sh.name AS shift_name, sh.start_local_time,
             ((cal.d + sh.start_local_time::time) AT TIME ZONE emp.tz)
               + make_interval(mins => sh.late_grace_minutes) AS due_at,
             cal.d <= (${scope.now}::timestamptz AT TIME ZONE emp.tz)::date AS elapsed,
             (EXTRACT(EPOCH FROM (sh.end_local_time::time - sh.start_local_time::time)) / 60)::int
               + CASE WHEN sh.end_local_time::time > sh.start_local_time::time THEN 0 ELSE 1440 END
               AS scheduled_minutes
      FROM emp
      JOIN cal ON (emp.hire_date IS NULL OR cal.d >= emp.hire_date)
              AND (emp.termination_date IS NULL OR cal.d <= emp.termination_date)
      JOIN employee_shift_assignments a
        ON a.employee_id = emp.id AND a.effective_from <= cal.d
       AND (a.effective_to IS NULL OR a.effective_to >= cal.d)
      JOIN shifts sh ON sh.id = a.shift_id AND EXTRACT(ISODOW FROM cal.d)::int = ANY(sh.work_days)
      WHERE emp.status = 'ACTIVE' OR (emp.status = 'TERMINATED' AND emp.termination_date IS NOT NULL)
    ),
    attended AS (
      SELECT ad.id, ad.employee_id, ad.local_work_date, ad.shift_id, ad.status, ad.is_late, ad.late_minutes,
             ad.first_check_in_at, ad.last_check_out_at, ad.gross_work_seconds, ad.break_seconds,
             ad.net_work_seconds, ad.has_adjustments
      FROM attendance_days ad
      WHERE ad.organization_id = ${scope.organizationId}::uuid
        AND ad.employee_id = ANY(${ids}::uuid[])
        AND ad.local_work_date BETWEEN ${scope.from}::date AND ${scope.to}::date
        AND ad.first_check_in_at IS NOT NULL
    ),
    absent AS (
      SELECT sc.employee_id, sc.work_date, sc.shift_name, sc.start_local_time
      FROM scheduled sc
      WHERE sc.due_at <= ${scope.now}::timestamptz
        AND NOT EXISTS (
          SELECT 1 FROM attended ad WHERE ad.employee_id = sc.employee_id AND ad.local_work_date = sc.work_date
        )
    ),
    report_rows AS (
      SELECT ad.local_work_date AS work_date, ad.employee_id, ad.id AS attendance_day_id,
             CASE WHEN ad.is_late THEN 'LATE' WHEN ad.status = 'IN_PROGRESS' THEN 'IN_PROGRESS' ELSE 'PRESENT' END
               AS row_status,
             sh.name AS shift_name, ad.first_check_in_at, ad.last_check_out_at, ad.late_minutes,
             ad.gross_work_seconds, ad.break_seconds, ad.net_work_seconds, ad.has_adjustments
      FROM attended ad
      LEFT JOIN shifts sh ON sh.id = ad.shift_id
      UNION ALL
      SELECT ab.work_date, ab.employee_id, NULL::uuid, 'ABSENT', ab.shift_name, NULL, NULL, 0, 0, 0, 0,
             COALESCE(empty.has_adjustments, false)
      FROM absent ab
      LEFT JOIN attendance_days empty
        ON empty.employee_id = ab.employee_id AND empty.local_work_date = ab.work_date
    )`;
}

function statusCondition(status: StatusFilter | undefined): Prisma.Sql {
  switch (status) {
    case 'PRESENT':
      return Prisma.sql`r.row_status IN ('PRESENT', 'IN_PROGRESS')`;
    case 'LATE':
      return Prisma.sql`r.row_status = 'LATE'`;
    case 'ABSENT':
      return Prisma.sql`r.row_status = 'ABSENT'`;
    default:
      return Prisma.sql`TRUE`;
  }
}

export type AttendanceReportRow = {
  work_date: Date;
  employee_id: string;
  attendance_day_id: string | null;
  employee_code: string;
  first_name: string;
  last_name: string;
  department_name: string | null;
  shift_name: string | null;
  row_status: RowStatus;
  first_check_in_at: Date | null;
  last_check_out_at: Date | null;
  late_minutes: number;
  gross_work_seconds: number;
  break_seconds: number;
  net_work_seconds: number;
  has_adjustments: boolean;
};

/** One page of attendance report rows: newest date first, then employee code. */
export function attendanceRows(
  db: DbClient,
  scope: ReportScope,
  options: { status?: StatusFilter; limit: number; offset: number },
): Promise<AttendanceReportRow[]> {
  return db.$queryRaw<AttendanceReportRow[]>(Prisma.sql`
    ${baseCtes(scope)}
    SELECT r.work_date, r.employee_id, r.attendance_day_id, emp.employee_code, emp.first_name, emp.last_name,
           emp.department_name, r.shift_name, r.row_status, r.first_check_in_at, r.last_check_out_at,
           r.late_minutes, r.gross_work_seconds, r.break_seconds, r.net_work_seconds, r.has_adjustments
    FROM report_rows r
    JOIN emp ON emp.id = r.employee_id
    WHERE ${statusCondition(options.status)}
    ORDER BY r.work_date DESC, emp.employee_code ASC
    LIMIT ${options.limit} OFFSET ${options.offset}`);
}

export type AttendanceSummary = {
  total: number;
  present: number;
  late: number;
  absent: number;
  totalNetWorkSeconds: number;
};

/** Totals over ALL rows matching the filters (not just one page). `present` includes late days. */
export async function attendanceSummary(
  db: DbClient,
  scope: ReportScope,
  status?: StatusFilter,
): Promise<AttendanceSummary> {
  const [row] = await db.$queryRaw<
    Array<{ total: number; present: number; late: number; absent: number; total_net: bigint | number }>
  >(Prisma.sql`
    ${baseCtes(scope)}
    SELECT count(*)::int AS total,
           (count(*) FILTER (WHERE r.row_status <> 'ABSENT'))::int AS present,
           (count(*) FILTER (WHERE r.row_status = 'LATE'))::int AS late,
           (count(*) FILTER (WHERE r.row_status = 'ABSENT'))::int AS absent,
           COALESCE(sum(r.net_work_seconds), 0)::bigint AS total_net
    FROM report_rows r
    WHERE ${statusCondition(status)}`);
  return {
    total: row?.total ?? 0,
    present: row?.present ?? 0,
    late: row?.late ?? 0,
    absent: row?.absent ?? 0,
    totalNetWorkSeconds: Number(row?.total_net ?? 0),
  };
}

export type DailyCounts = {
  work_date: Date;
  scheduled: number;
  present: number;
  late: number;
  absent: number;
};

/** Per-date counts for the dashboard (trend and the selected day). */
export function dailyCounts(db: DbClient, scope: ReportScope): Promise<DailyCounts[]> {
  return db.$queryRaw<DailyCounts[]>(Prisma.sql`
    ${baseCtes(scope)}
    SELECT cal.d AS work_date,
           (SELECT count(*) FROM scheduled sc WHERE sc.work_date = cal.d)::int AS scheduled,
           (SELECT count(*) FROM attended ad WHERE ad.local_work_date = cal.d)::int AS present,
           (SELECT count(*) FROM attended ad WHERE ad.local_work_date = cal.d AND ad.is_late)::int AS late,
           (SELECT count(*) FROM absent ab WHERE ab.work_date = cal.d)::int AS absent
    FROM cal
    ORDER BY cal.d ASC`);
}

export type AbsentRow = {
  employee_id: string;
  work_date: Date;
  first_name: string;
  last_name: string;
  shift_name: string;
  start_local_time: string;
};

/** Absent employees in the range (dashboard exceptions). */
export function absentRows(db: DbClient, scope: ReportScope, limit: number): Promise<AbsentRow[]> {
  return db.$queryRaw<AbsentRow[]>(Prisma.sql`
    ${baseCtes(scope)}
    SELECT ab.employee_id, ab.work_date, emp.first_name, emp.last_name, ab.shift_name, ab.start_local_time
    FROM absent ab
    JOIN emp ON emp.id = ab.employee_id
    ORDER BY ab.work_date DESC, emp.employee_code ASC
    LIMIT ${limit}`);
}

export type WorkingHoursRow = {
  employee_id: string;
  employee_code: string;
  first_name: string;
  last_name: string;
  department_name: string | null;
  days_scheduled: number;
  days_worked: number;
  days_absent: number;
  late_days: number;
  gross_work_seconds: bigint | number;
  break_seconds: bigint | number;
  net_work_seconds: bigint | number;
  scheduled_seconds: bigint | number;
};

/** Per-employee aggregates on top of the shared CTEs. */
function workingHoursCtes(scope: ReportScope): Prisma.Sql {
  return Prisma.sql`
    ${baseCtes(scope)},
    sched AS (
      SELECT sc.employee_id,
             (count(*) FILTER (WHERE sc.elapsed))::int AS days_scheduled,
             (COALESCE(sum(sc.scheduled_minutes) FILTER (WHERE sc.elapsed), 0) * 60)::bigint AS scheduled_seconds
      FROM scheduled sc GROUP BY sc.employee_id
    ),
    att AS (
      SELECT ad.employee_id, count(*)::int AS days_worked, (count(*) FILTER (WHERE ad.is_late))::int AS late_days,
             sum(ad.gross_work_seconds)::bigint AS gross_work_seconds, sum(ad.break_seconds)::bigint AS break_seconds,
             sum(ad.net_work_seconds)::bigint AS net_work_seconds
      FROM attended ad GROUP BY ad.employee_id
    ),
    absences AS (
      SELECT ab.employee_id, count(*)::int AS days_absent FROM absent ab GROUP BY ab.employee_id
    ),
    per_employee AS (
      SELECT emp.id AS employee_id, emp.employee_code, emp.first_name, emp.last_name, emp.department_name,
             COALESCE(sched.days_scheduled, 0) AS days_scheduled,
             COALESCE(att.days_worked, 0) AS days_worked,
             COALESCE(absences.days_absent, 0) AS days_absent,
             COALESCE(att.late_days, 0) AS late_days,
             COALESCE(att.gross_work_seconds, 0) AS gross_work_seconds,
             COALESCE(att.break_seconds, 0) AS break_seconds,
             COALESCE(att.net_work_seconds, 0) AS net_work_seconds,
             COALESCE(sched.scheduled_seconds, 0) AS scheduled_seconds
      FROM emp
      LEFT JOIN sched ON sched.employee_id = emp.id
      LEFT JOIN att ON att.employee_id = emp.id
      LEFT JOIN absences ON absences.employee_id = emp.id
      WHERE emp.status = 'ACTIVE' OR COALESCE(att.days_worked, 0) > 0 OR COALESCE(sched.days_scheduled, 0) > 0
    )`;
}

/**
 * One row per employee. Scheduled days/time only count dates that have begun in the employee's
 * timezone (so a range reaching into the future does not inflate them). Employees who are
 * neither ACTIVE nor have anything in the range are left out.
 */
export function workingHoursRows(
  db: DbClient,
  scope: ReportScope,
  options: { limit: number; offset: number },
): Promise<WorkingHoursRow[]> {
  return db.$queryRaw<WorkingHoursRow[]>(Prisma.sql`
    ${workingHoursCtes(scope)}
    SELECT * FROM per_employee ORDER BY employee_code ASC LIMIT ${options.limit} OFFSET ${options.offset}`);
}

export async function workingHoursCount(db: DbClient, scope: ReportScope): Promise<number> {
  const [row] = await db.$queryRaw<Array<{ total: number }>>(Prisma.sql`
    ${workingHoursCtes(scope)}
    SELECT count(*)::int AS total FROM per_employee`);
  return row?.total ?? 0;
}
