import type { Prisma } from '@prisma/client';
import { DateTime } from 'luxon';
import { audit } from '../../common/audit/audit';
import type { PermissionKey } from '../../common/auth/permissions';
import type { Principal } from '../../common/auth/principal';
import { cameraScopeWhere, employeeScopeWhere } from '../../common/auth/scope';
import { prisma } from '../../common/db/prisma';
import { ForbiddenError, UnprocessableError, ValidationError } from '../../common/errors';
import { clock } from '../../common/utils/clock';
import {
  addDays,
  daysInclusive,
  dbDateToIso,
  toLocalDate,
  zonedInstant,
  type IsoDate,
} from '../../common/utils/dates';
import { paginated, type PaginatedResponse, type PaginationQuery } from '../../common/validation';
import { employeeFilterWhere } from '../attendance/attendance.service';
import { formatDuration, toCsv, type CsvCell } from './csv';
import {
  MAX_EXPORT_ROWS,
  MAX_REPORT_DAYS,
  type AttendanceReportFilters,
  type AttendanceReportRowDto,
  type CameraHealthReportFilters,
  type CameraHealthRowDto,
  type ExportBody,
  type WorkingHoursRowDto,
} from './reports.schema';
import {
  attendanceRows,
  attendanceSummary,
  workingHoursCount,
  workingHoursRows,
  type AttendanceReportRow,
  type ReportScope,
  type WorkingHoursRow,
} from './reports.sql';

type ReportPermission = Extract<PermissionKey, 'reports:view' | 'reports:export'>;

async function organizationTimezone(organizationId: string): Promise<string> {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { timezone: true },
  });
  return organization?.timezone ?? 'UTC';
}

/** Validated, inclusive calendar range of a report (at most 92 days). */
function resolveRange(filters: { from: string; to: string }, zone: string): { from: IsoDate; to: IsoDate } {
  const from = toLocalDate(filters.from, zone);
  const to = toLocalDate(filters.to, zone);
  if (to < from) throw new ValidationError([{ path: 'to', message: 'Must not be before "from"' }]);
  if (daysInclusive(from, to) > MAX_REPORT_DAYS) {
    throw new ValidationError([{ path: 'to', message: `The range must not exceed ${MAX_REPORT_DAYS} days` }]);
  }
  return { from, to };
}

/**
 * The employees a workforce report covers: the caller's data scope for the permission (the
 * same resolver `GET /attendance` uses) narrowed by the employee-level filters.
 */
async function reportScope(
  principal: Principal,
  permission: ReportPermission,
  filters: AttendanceReportFilters,
): Promise<{ scope: ReportScope; zone: string }> {
  const zone = await organizationTimezone(principal.organizationId);
  const range = resolveRange(filters, zone);
  const employeeScope = employeeScopeWhere(principal, permission);
  const employees = employeeScope
    ? await prisma.employee.findMany({
        where: { AND: [employeeScope, employeeFilterWhere(filters)] },
        select: { id: true },
      })
    : [];
  return {
    zone,
    scope: {
      organizationId: principal.organizationId,
      employeeIds: employees.map((employee) => employee.id),
      ...range,
      now: clock.now(),
    },
  };
}

// ───────────────────────── attendance report ─────────────────────────

const toAttendanceRow = (row: AttendanceReportRow): AttendanceReportRowDto => ({
  localWorkDate: dbDateToIso(row.work_date),
  employeeId: row.employee_id,
  employeeCode: row.employee_code,
  employeeName: `${row.first_name} ${row.last_name}`,
  departmentName: row.department_name,
  shiftName: row.shift_name,
  status: row.row_status,
  firstCheckInAt: row.first_check_in_at ? row.first_check_in_at.toISOString() : null,
  lastCheckOutAt: row.last_check_out_at ? row.last_check_out_at.toISOString() : null,
  lateMinutes: row.late_minutes,
  grossWorkSeconds: row.gross_work_seconds,
  breakSeconds: row.break_seconds,
  netWorkSeconds: row.net_work_seconds,
  hasAdjustments: row.has_adjustments,
});

type AttendanceReportMeta = {
  summary: { present: number; late: number; absent: number; totalNetWorkSeconds: number };
};

export async function attendanceReport(
  principal: Principal,
  query: AttendanceReportFilters & PaginationQuery,
): Promise<PaginatedResponse<AttendanceReportRowDto, AttendanceReportMeta>> {
  const { scope } = await reportScope(principal, 'reports:view', query);
  const [rows, summary] = await Promise.all([
    attendanceRows(prisma, scope, {
      status: query.status,
      limit: query.pageSize,
      offset: (query.page - 1) * query.pageSize,
    }),
    attendanceSummary(prisma, scope, query.status),
  ]);
  return paginated(
    rows.map(toAttendanceRow),
    { page: query.page, pageSize: query.pageSize, total: summary.total },
    {
      summary: {
        present: summary.present,
        late: summary.late,
        absent: summary.absent,
        totalNetWorkSeconds: summary.totalNetWorkSeconds,
      },
    },
  );
}

// ───────────────────────── working hours report ─────────────────────────

function toWorkingHoursRow(row: WorkingHoursRow): WorkingHoursRowDto {
  const net = Number(row.net_work_seconds);
  const scheduled = Number(row.scheduled_seconds);
  return {
    employeeId: row.employee_id,
    employeeCode: row.employee_code,
    employeeName: `${row.first_name} ${row.last_name}`,
    departmentName: row.department_name,
    daysScheduled: row.days_scheduled,
    daysWorked: row.days_worked,
    daysAbsent: row.days_absent,
    lateDays: row.late_days,
    grossWorkSeconds: Number(row.gross_work_seconds),
    breakSeconds: Number(row.break_seconds),
    netWorkSeconds: net,
    scheduledSeconds: scheduled,
    overtimeSeconds: Math.max(0, net - scheduled),
    averageNetSecondsPerDay: row.days_worked > 0 ? Math.round(net / row.days_worked) : 0,
  };
}

export async function workingHoursReport(
  principal: Principal,
  query: AttendanceReportFilters & PaginationQuery,
): Promise<PaginatedResponse<WorkingHoursRowDto>> {
  const { scope } = await reportScope(principal, 'reports:view', query);
  const [rows, total] = await Promise.all([
    workingHoursRows(prisma, scope, { limit: query.pageSize, offset: (query.page - 1) * query.pageSize }),
    workingHoursCount(prisma, scope),
  ]);
  return paginated(rows.map(toWorkingHoursRow), { page: query.page, pageSize: query.pageSize, total });
}

// ───────────────────────── camera health report ─────────────────────────

/**
 * Reads the camera tables through Prisma with `cameraScopeWhere` only — the reports module has
 * no dependency on the cameras module or on the media gateway.
 */
async function cameraHealthRows(
  principal: Principal,
  filters: CameraHealthReportFilters,
  page: { skip: number; take: number },
): Promise<{ rows: CameraHealthRowDto[]; total: number }> {
  const zone = await organizationTimezone(principal.organizationId);
  const range = resolveRange(filters, zone);
  const cameraScope = cameraScopeWhere(principal, 'cameras:read');
  if (!cameraScope) throw new ForbiddenError();

  const where: Prisma.CameraWhereInput = {
    AND: [cameraScope, filters.siteId ? { siteId: filters.siteId } : {}],
  };
  const [cameras, total] = await Promise.all([
    prisma.camera.findMany({
      where,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      ...page,
      select: {
        id: true,
        name: true,
        status: true,
        lastHealthCheckAt: true,
        lastOnlineAt: true,
        site: { select: { name: true } },
      },
    }),
    prisma.camera.count({ where }),
  ]);

  const counts = cameras.length
    ? await prisma.cameraHealthEvent.groupBy({
        by: ['cameraId', 'status'],
        where: {
          organizationId: principal.organizationId,
          cameraId: { in: cameras.map((camera) => camera.id) },
          checkedAt: {
            gte: zonedInstant(range.from, '00:00', zone),
            lt: zonedInstant(addDays(range.to, 1), '00:00', zone),
          },
        },
        _count: { _all: true },
      })
    : [];
  const countOf = (cameraId: string, status: 'ONLINE' | 'OFFLINE' | 'ERROR') =>
    counts.find((entry) => entry.cameraId === cameraId && entry.status === status)?._count._all ?? 0;

  const rows = cameras.map((camera): CameraHealthRowDto => {
    const online = countOf(camera.id, 'ONLINE');
    const offline = countOf(camera.id, 'OFFLINE');
    const error = countOf(camera.id, 'ERROR');
    const checks = online + offline + error;
    return {
      cameraId: camera.id,
      cameraName: camera.name,
      siteName: camera.site.name,
      status: camera.status,
      checks,
      onlineChecks: online,
      offlineChecks: offline,
      errorChecks: error,
      uptimePercent: checks > 0 ? Math.round((online / checks) * 1000) / 10 : null,
      lastHealthCheckAt: camera.lastHealthCheckAt ? camera.lastHealthCheckAt.toISOString() : null,
      lastOnlineAt: camera.lastOnlineAt ? camera.lastOnlineAt.toISOString() : null,
    };
  });
  return { rows, total };
}

export async function cameraHealthReport(
  principal: Principal,
  query: CameraHealthReportFilters & PaginationQuery,
): Promise<PaginatedResponse<CameraHealthRowDto>> {
  const { rows, total } = await cameraHealthRows(principal, query, {
    skip: (query.page - 1) * query.pageSize,
    take: query.pageSize,
  });
  return paginated(rows, { page: query.page, pageSize: query.pageSize, total });
}

// ───────────────────────── CSV export ─────────────────────────

export type ReportExport = { filename: string; csv: string; rowCount: number };

const tooLarge = (count: number) =>
  new UnprocessableError(
    `The export would contain ${count} rows; the limit is ${MAX_EXPORT_ROWS}. Narrow the date range or filters.`,
    [{ path: 'filters', message: `More than ${MAX_EXPORT_ROWS} rows` }],
  );

/** Timestamps are rendered as wall-clock time in the organization timezone (named in the header). */
const localTime = (value: string | null, zone: string): string =>
  value ? DateTime.fromISO(value, { zone }).toFormat('yyyy-MM-dd HH:mm') : '';

async function exportAttendance(principal: Principal, filters: AttendanceReportFilters) {
  const { scope, zone } = await reportScope(principal, 'reports:export', filters);
  const summary = await attendanceSummary(prisma, scope, filters.status);
  if (summary.total > MAX_EXPORT_ROWS) throw tooLarge(summary.total);
  const rows = (
    await attendanceRows(prisma, scope, { status: filters.status, limit: MAX_EXPORT_ROWS, offset: 0 })
  ).map(toAttendanceRow);
  const headers = [
    'Date',
    'Employee code',
    'Employee',
    'Department',
    'Shift',
    'Status',
    `First check-in (${zone})`,
    `Last check-out (${zone})`,
    'Late (min)',
    'Gross work (h:mm)',
    'Breaks (h:mm)',
    'Net work (h:mm)',
    'Adjusted',
  ];
  const cells = rows.map((row): CsvCell[] => [
    row.localWorkDate,
    row.employeeCode,
    row.employeeName,
    row.departmentName,
    row.shiftName,
    row.status,
    localTime(row.firstCheckInAt, zone),
    localTime(row.lastCheckOutAt, zone),
    row.lateMinutes,
    formatDuration(row.grossWorkSeconds),
    formatDuration(row.breakSeconds),
    formatDuration(row.netWorkSeconds),
    row.hasAdjustments ? 'Yes' : 'No',
  ]);
  return { headers, cells, range: scope };
}

async function exportWorkingHours(principal: Principal, filters: AttendanceReportFilters) {
  const { scope } = await reportScope(principal, 'reports:export', filters);
  const total = await workingHoursCount(prisma, scope);
  if (total > MAX_EXPORT_ROWS) throw tooLarge(total);
  const rows = (await workingHoursRows(prisma, scope, { limit: MAX_EXPORT_ROWS, offset: 0 })).map(
    toWorkingHoursRow,
  );
  const headers = [
    'Employee code',
    'Employee',
    'Department',
    'Days scheduled',
    'Days worked',
    'Days absent',
    'Late days',
    'Gross work (h:mm)',
    'Breaks (h:mm)',
    'Net work (h:mm)',
    'Scheduled (h:mm)',
    'Overtime (h:mm)',
    'Average net per day (h:mm)',
  ];
  const cells = rows.map((row): CsvCell[] => [
    row.employeeCode,
    row.employeeName,
    row.departmentName,
    row.daysScheduled,
    row.daysWorked,
    row.daysAbsent,
    row.lateDays,
    formatDuration(row.grossWorkSeconds),
    formatDuration(row.breakSeconds),
    formatDuration(row.netWorkSeconds),
    formatDuration(row.scheduledSeconds),
    formatDuration(row.overtimeSeconds),
    formatDuration(row.averageNetSecondsPerDay),
  ]);
  return { headers, cells, range: scope };
}

async function exportCameraHealth(principal: Principal, filters: CameraHealthReportFilters) {
  const zone = await organizationTimezone(principal.organizationId);
  const range = resolveRange(filters, zone);
  const { rows, total } = await cameraHealthRows(principal, filters, { skip: 0, take: MAX_EXPORT_ROWS });
  if (total > MAX_EXPORT_ROWS) throw tooLarge(total);
  const headers = [
    'Camera',
    'Site',
    'Status',
    'Checks',
    'Online checks',
    'Offline checks',
    'Error checks',
    'Uptime (%)',
    `Last health check (${zone})`,
    `Last online (${zone})`,
  ];
  const cells = rows.map((row): CsvCell[] => [
    row.cameraName,
    row.siteName,
    row.status,
    row.checks,
    row.onlineChecks,
    row.offlineChecks,
    row.errorChecks,
    row.uptimePercent,
    localTime(row.lastHealthCheckAt, zone),
    localTime(row.lastOnlineAt, zone),
  ]);
  return { headers, cells, range };
}

/**
 * Synchronous CSV export, scoped by `reports:export` exactly like the JSON reports are scoped
 * by `reports:view`. Capped at 50 000 rows (422 beyond) and always audited.
 */
export async function exportReport(principal: Principal, body: ExportBody): Promise<ReportExport> {
  let built: { headers: string[]; cells: CsvCell[][]; range: { from: IsoDate; to: IsoDate } };
  switch (body.report) {
    case 'attendance':
      built = await exportAttendance(principal, body.filters);
      break;
    case 'working-hours':
      built = await exportWorkingHours(principal, body.filters);
      break;
    case 'camera-health':
      built = await exportCameraHealth(principal, body.filters);
      break;
  }

  await audit.record(prisma, {
    action: 'report.exported',
    entityType: 'report',
    entityId: body.report,
    metadata: { report: body.report, filters: body.filters, rowCount: built.cells.length },
  });
  return {
    filename: `${body.report}_${built.range.from}_${built.range.to}.csv`,
    csv: toCsv(built.headers, built.cells),
    rowCount: built.cells.length,
  };
}
