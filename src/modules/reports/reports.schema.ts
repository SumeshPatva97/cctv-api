import {
  isoDateSchema,
  paginationQuerySchema,
  timestampSchema,
  uuidSchema,
  z,
} from '../../common/validation';

/** `from` / `to`: a calendar date, or an ISO timestamp (taken as its date in the organization timezone). */
const dateFilterSchema = z
  .string()
  .trim()
  .refine(
    (value) =>
      isoDateSchema.safeParse(value).success ||
      z.string().datetime({ offset: true }).safeParse(value).success,
    'Must be a date (YYYY-MM-DD) or an ISO 8601 timestamp',
  )
  .openapi({ example: '2026-11-30' });

export const MAX_REPORT_DAYS = 92;
export const MAX_EXPORT_ROWS = 50_000;

const reportStatusSchema = z.enum(['PRESENT', 'LATE', 'ABSENT']);

const attendanceFilters = {
  from: dateFilterSchema,
  to: dateFilterSchema,
  employeeId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  siteId: uuidSchema.optional(),
  status: reportStatusSchema.optional().openapi({
    description: 'PRESENT also matches on-time days still in progress. Ignored by the working-hours report.',
  }),
};
const cameraFilters = { from: dateFilterSchema, to: dateFilterSchema, siteId: uuidSchema.optional() };

export const attendanceReportQuerySchema = paginationQuerySchema.extend(attendanceFilters);
export type AttendanceReportQuery = z.infer<typeof attendanceReportQuerySchema>;
export type AttendanceReportFilters = Omit<AttendanceReportQuery, 'page' | 'pageSize'>;

export const cameraHealthReportQuerySchema = paginationQuerySchema.extend(cameraFilters);
export type CameraHealthReportQuery = z.infer<typeof cameraHealthReportQuerySchema>;
export type CameraHealthReportFilters = Omit<CameraHealthReportQuery, 'page' | 'pageSize'>;

export const attendanceReportRowSchema = z
  .object({
    localWorkDate: isoDateSchema,
    employeeId: uuidSchema,
    employeeCode: z.string(),
    employeeName: z.string(),
    departmentName: z.string().nullable(),
    shiftName: z.string().nullable(),
    status: z.enum(['PRESENT', 'LATE', 'ABSENT', 'IN_PROGRESS']),
    firstCheckInAt: timestampSchema.nullable(),
    lastCheckOutAt: timestampSchema.nullable(),
    lateMinutes: z.number().int(),
    grossWorkSeconds: z.number().int(),
    breakSeconds: z.number().int(),
    netWorkSeconds: z.number().int(),
    hasAdjustments: z.boolean(),
  })
  .openapi('AttendanceReportRow');
export type AttendanceReportRowDto = z.infer<typeof attendanceReportRowSchema>;

export const attendanceReportMetaSchema = z
  .object({
    page: z.number().int(),
    pageSize: z.number().int(),
    total: z.number().int(),
    totalPages: z.number().int(),
    summary: z.object({
      present: z.number().int().openapi({ description: 'Attended days — includes late days' }),
      late: z.number().int(),
      absent: z.number().int(),
      totalNetWorkSeconds: z.number().int(),
    }),
  })
  .openapi('AttendanceReportMeta');

export const workingHoursRowSchema = z
  .object({
    employeeId: uuidSchema,
    employeeCode: z.string(),
    employeeName: z.string(),
    departmentName: z.string().nullable(),
    daysScheduled: z.number().int(),
    daysWorked: z.number().int(),
    daysAbsent: z.number().int(),
    lateDays: z.number().int(),
    grossWorkSeconds: z.number().int(),
    breakSeconds: z.number().int(),
    netWorkSeconds: z.number().int(),
    scheduledSeconds: z.number().int(),
    overtimeSeconds: z.number().int(),
    averageNetSecondsPerDay: z.number().int(),
  })
  .openapi('WorkingHoursReportRow');
export type WorkingHoursRowDto = z.infer<typeof workingHoursRowSchema>;

export const cameraHealthRowSchema = z
  .object({
    cameraId: uuidSchema,
    cameraName: z.string(),
    siteName: z.string(),
    status: z.enum(['PENDING', 'CONFIGURING', 'ONLINE', 'OFFLINE', 'ERROR', 'DISABLED']),
    checks: z.number().int(),
    onlineChecks: z.number().int(),
    offlineChecks: z.number().int(),
    errorChecks: z.number().int(),
    uptimePercent: z
      .number()
      .nullable()
      .openapi({ description: 'null when there were no checks in the range' }),
    lastHealthCheckAt: timestampSchema.nullable(),
    lastOnlineAt: timestampSchema.nullable(),
  })
  .openapi('CameraHealthReportRow');
export type CameraHealthRowDto = z.infer<typeof cameraHealthRowSchema>;

export const exportBodySchema = z
  .discriminatedUnion('report', [
    z.object({ report: z.literal('attendance'), filters: z.object(attendanceFilters).strict() }).strict(),
    z.object({ report: z.literal('working-hours'), filters: z.object(attendanceFilters).strict() }).strict(),
    z.object({ report: z.literal('camera-health'), filters: z.object(cameraFilters).strict() }).strict(),
  ])
  .openapi('ReportExportRequest');
export type ExportBody = z.infer<typeof exportBodySchema>;
