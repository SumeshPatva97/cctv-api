import type supertest from 'supertest';
import { z } from 'zod';

/**
 * The response shapes of docs/API-CONTRACT.md, transcribed BY HAND from the contract text (§1–§7,
 * §10) — deliberately not imported from the implementation's Zod schemas, so that a field that is
 * renamed, dropped, added or changes type on either side makes a test fail.
 *
 * Every object is strict: a property the contract does not list is a contract violation.
 */

const obj = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

// ───────────────────────── primitives (§ intro) ─────────────────────────

/** "IDs are UUID strings." */
export const id = z.string().uuid();
/** "All timestamps are ISO 8601 UTC strings (2026-11-30T08:30:00.000Z)." */
export const timestamp = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'not an ISO 8601 UTC timestamp');
/** "Calendar dates are YYYY-MM-DD." */
export const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'not a YYYY-MM-DD date');
/** "Local times are HH:mm." */
export const localTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'not an HH:mm time');
const int = z.number().int();
const count = int.nonnegative();

// ───────────────────────── §1 envelopes ─────────────────────────

export const pageMeta = obj({ page: int, pageSize: int, total: count, totalPages: count });
export const single = <T extends z.ZodTypeAny>(schema: T) => obj({ data: schema });
export const list = <T extends z.ZodTypeAny, M extends z.ZodTypeAny = typeof pageMeta>(schema: T, meta?: M) =>
  obj({ data: z.array(schema), meta: meta ?? pageMeta });

export type ListSchema = ReturnType<typeof list>;

export const errorEnvelope = obj({
  error: obj({
    code: z.string(),
    message: z.string().min(1),
    requestId: z.string().regex(/^req_/),
    details: z.array(z.record(z.string(), z.unknown())),
  }),
});
/** `details[]` of a VALIDATION_ERROR: `{ path, message }`. */
export const validationDetail = obj({ path: z.string(), message: z.string() });

// ───────────────────────── §2 authentication ─────────────────────────

const dataScope = z.enum(['ORGANIZATION', 'TEAM', 'SELF']);

export const Me = obj({
  id,
  email: z.string(),
  fullName: z.string(),
  organization: obj({ id, name: z.string(), timezone: z.string() }),
  roles: z.array(obj({ id, key: z.string().nullable(), name: z.string(), siteId: id.nullable(), dataScope })),
  permissions: z.array(z.string()),
  employee: obj({
    id,
    employeeCode: z.string(),
    firstName: z.string(),
    lastName: z.string(),
    departmentId: id.nullable(),
    siteId: id.nullable(),
  }).nullable(),
  mfaEnabled: z.boolean(),
  mfaEnrollmentRequired: z.boolean(),
  mustChangePassword: z.boolean(),
});
export const CsrfToken = obj({ csrfToken: z.string().min(1) });
export const SessionUser = obj({ user: Me });
export const MfaChallenge = obj({ mfaRequired: z.literal(true), mfaToken: z.string().min(1) });
export const MfaSetup = obj({ otpauthUrl: z.string().startsWith('otpauth://'), secret: z.string().min(1) });

// ───────────────────────── §4 organization, sites, users, roles ─────────────────────────

export const Organization = obj({
  id,
  name: z.string(),
  timezone: z.string(),
  status: z.enum(['ACTIVE', 'SUSPENDED']),
  settings: obj({
    enforceMfaForPrivilegedRoles: z.boolean(),
    defaultLateGraceMinutes: z.number(),
    auditRetentionDays: z.number(),
    cameraNoticeText: z.string(),
  }),
});
const recordStatus = z.enum(['ACTIVE', 'ARCHIVED']);
export const Site = obj({
  id,
  name: z.string(),
  address: z.string().nullable(),
  timezone: z.string().nullable(),
  status: recordStatus,
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const User = obj({
  id,
  email: z.string(),
  fullName: z.string(),
  status: z.enum(['ACTIVE', 'DISABLED']),
  mfaEnabled: z.boolean(),
  mustChangePassword: z.boolean(),
  lastLoginAt: timestamp.nullable(),
  roles: z.array(obj({ id, key: z.string().nullable(), name: z.string(), siteId: id.nullable() })),
  employee: obj({ id, employeeCode: z.string(), firstName: z.string(), lastName: z.string() }).nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const Role = obj({
  id,
  key: z.string().nullable(),
  name: z.string(),
  description: z.string().nullable(),
  dataScope,
  isSystem: z.boolean(),
  isPrivileged: z.boolean(),
  permissions: z.array(z.string()),
  userCount: count,
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const Permission = obj({ key: z.string(), description: z.string() });

// ───────────────────────── §5 departments, employees, shifts ─────────────────────────

const personRef = obj({ id, firstName: z.string(), lastName: z.string() });
export const Department = obj({
  id,
  name: z.string(),
  description: z.string().nullable(),
  siteId: id.nullable(),
  managerEmployeeId: id.nullable(),
  manager: personRef.nullable(),
  employeeCount: count,
  status: recordStatus,
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const Employee = obj({
  id,
  employeeCode: z.string(),
  firstName: z.string(),
  lastName: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  jobTitle: z.string().nullable(),
  status: z.enum(['ACTIVE', 'INACTIVE', 'TERMINATED']),
  hireDate: date.nullable(),
  terminationDate: date.nullable(),
  departmentId: id.nullable(),
  department: obj({ id, name: z.string() }).nullable(),
  managerId: id.nullable(),
  manager: personRef.nullable(),
  siteId: id.nullable(),
  site: obj({ id, name: z.string() }).nullable(),
  userId: id.nullable(),
  user: obj({ id, email: z.string(), status: z.enum(['ACTIVE', 'DISABLED']) }).nullable(),
  currentShift: obj({
    assignmentId: id,
    shiftId: id,
    name: z.string(),
    startLocalTime: localTime,
    endLocalTime: localTime,
  }).nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
const breakType = z.enum(['MEAL', 'REST', 'OTHER']);
export const Shift = obj({
  id,
  name: z.string(),
  startLocalTime: localTime,
  endLocalTime: localTime,
  isOvernight: z.boolean(),
  workDays: z.array(int.min(1).max(7)),
  lateGraceMinutes: int,
  breakPolicy: obj({ paidBreakTypes: z.array(breakType), paidBreakMinutesCap: z.number().nullable() }),
  scheduledMinutes: int,
  assignedEmployeeCount: count,
  status: recordStatus,
  createdAt: timestamp,
  updatedAt: timestamp,
});
const shiftRef = obj({ id, name: z.string(), startLocalTime: localTime, endLocalTime: localTime });
export const ShiftAssignment = obj({
  id,
  employeeId: id,
  shiftId: id,
  shift: shiftRef,
  effectiveFrom: date,
  effectiveTo: date.nullable(),
  createdAt: timestamp,
});

// ───────────────────────── §6 attendance ─────────────────────────

const source = z.enum(['EMPLOYEE_MANUAL', 'ADMIN_MANUAL', 'SYSTEM']);
export const Break = obj({
  id,
  workSessionId: id,
  breakType,
  startedAt: timestamp,
  endedAt: timestamp.nullable(),
  durationSeconds: count.nullable(),
});
export const WorkSession = obj({
  id,
  startedAt: timestamp,
  endedAt: timestamp.nullable(),
  source,
  siteId: id.nullable(),
  voidedAt: timestamp.nullable(),
  durationSeconds: count.nullable(),
  breaks: z.array(Break),
});
export const AttendanceEvent = obj({
  id,
  eventType: z.enum(['CHECK_IN', 'CHECK_OUT', 'BREAK_START', 'BREAK_END', 'ADMIN_ADJUSTMENT']),
  occurredAt: timestamp,
  receivedAt: timestamp,
  clientReportedAt: timestamp.nullable(),
  source,
  actor: obj({ id, fullName: z.string() }).nullable(),
  note: z.string().nullable(),
  metadata: z.unknown().nullable(),
});
const attendanceDayShape = {
  id,
  employeeId: id,
  employee: obj({
    id,
    employeeCode: z.string(),
    firstName: z.string(),
    lastName: z.string(),
    departmentId: id.nullable(),
    departmentName: z.string().nullable(),
  }),
  localWorkDate: date,
  timezone: z.string(),
  shift: shiftRef.nullable(),
  status: z.enum(['IN_PROGRESS', 'COMPLETED']),
  firstCheckInAt: timestamp.nullable(),
  lastCheckOutAt: timestamp.nullable(),
  isLate: z.boolean(),
  lateMinutes: count,
  grossWorkSeconds: count,
  breakSeconds: count,
  deductedBreakSeconds: count,
  netWorkSeconds: count,
  flaggedForReview: z.boolean(),
  flagReason: z.string().nullable(),
  hasAdjustments: z.boolean(),
  createdAt: timestamp,
  updatedAt: timestamp,
};
export const AttendanceDay = obj(attendanceDayShape);
export const CorrectionChange = z.discriminatedUnion('type', [
  obj({ type: z.literal('ADD_SESSION'), startedAt: timestamp, endedAt: timestamp }),
  obj({
    type: z.literal('EDIT_SESSION'),
    workSessionId: id,
    startedAt: timestamp.optional(),
    endedAt: timestamp.optional(),
  }),
  obj({ type: z.literal('VOID_SESSION'), workSessionId: id }),
  obj({
    type: z.literal('EDIT_BREAK'),
    breakId: id,
    startedAt: timestamp.optional(),
    endedAt: timestamp.optional(),
  }),
]);
const userRef = obj({ id, fullName: z.string() });
export const CorrectionRequest = obj({
  id,
  employeeId: id,
  employee: obj({ id, employeeCode: z.string(), firstName: z.string(), lastName: z.string() }),
  attendanceDayId: id.nullable(),
  localWorkDate: date,
  type: z.enum(['ADD_SESSION', 'EDIT_SESSION', 'VOID_SESSION', 'EDIT_BREAK']),
  requestedChange: CorrectionChange,
  reason: z.string(),
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']),
  requestedBy: userRef,
  reviewedBy: userRef.nullable(),
  reviewedAt: timestamp.nullable(),
  reviewNote: z.string().nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export const AttendanceDayDetail = obj({
  ...attendanceDayShape,
  sessions: z.array(WorkSession),
  events: z.array(AttendanceEvent),
  corrections: z.array(CorrectionRequest),
});
const action = z.enum(['CHECK_IN', 'CHECK_OUT', 'BREAK_START', 'BREAK_END']);
export const AttendanceToday = obj({
  state: z.enum(['NOT_STARTED', 'WORKING', 'ON_BREAK', 'COMPLETED']),
  serverTime: timestamp,
  timezone: z.string(),
  localDate: date,
  shift: obj({
    id,
    name: z.string(),
    startLocalTime: localTime,
    endLocalTime: localTime,
    lateGraceMinutes: int,
  }).nullable(),
  day: AttendanceDay.nullable(),
  openSession: WorkSession.nullable(),
  openBreak: Break.nullable(),
  liveGrossWorkSeconds: count,
  liveBreakSeconds: count,
  liveNetWorkSeconds: count,
  allowedActions: z.array(action),
});
export const AttendanceSummary = obj({
  from: date,
  to: date,
  daysWorked: count,
  lateDays: count,
  grossWorkSeconds: count,
  breakSeconds: count,
  netWorkSeconds: count,
  scheduledSeconds: count,
  days: z.array(
    obj({
      localWorkDate: date,
      netWorkSeconds: count,
      isLate: z.boolean(),
      status: z.enum(['IN_PROGRESS', 'COMPLETED']),
    }),
  ),
});

// ───────────────────────── §7 dashboard and reports ─────────────────────────

export const DashboardSummary = obj({
  date,
  timezone: z.string(),
  generatedAt: timestamp,
  attendance: obj({
    scheduled: count,
    present: count,
    absent: count,
    late: count,
    onBreak: count,
    working: count,
    completed: count,
    activeEmployees: count,
  }).nullable(),
  cameras: obj({
    total: count,
    online: count,
    offline: count,
    error: count,
    disabled: count,
    pending: count,
  }).nullable(),
  trend: z.array(obj({ date, present: count, late: count, absent: count })).nullable(),
  exceptions: z
    .array(
      obj({
        attendanceDayId: id.nullable(),
        employeeId: id,
        employeeName: z.string(),
        type: z.enum(['LATE', 'ABSENT', 'FLAGGED', 'MISSING_CHECK_OUT']),
        detail: z.string(),
      }),
    )
    .max(20)
    .nullable(),
  pendingCorrections: count.nullable(),
  recentActivity: z
    .array(
      obj({
        id,
        action: z.string(),
        entityType: z.string(),
        entityId: z.string().nullable(),
        actorName: z.string().nullable(),
        createdAt: timestamp,
      }),
    )
    .max(10)
    .nullable(),
});
export const AttendanceReportRow = obj({
  localWorkDate: date,
  employeeId: id,
  employeeCode: z.string(),
  employeeName: z.string(),
  departmentName: z.string().nullable(),
  shiftName: z.string().nullable(),
  status: z.enum(['PRESENT', 'LATE', 'ABSENT', 'IN_PROGRESS']),
  firstCheckInAt: timestamp.nullable(),
  lastCheckOutAt: timestamp.nullable(),
  lateMinutes: count,
  grossWorkSeconds: count,
  breakSeconds: count,
  netWorkSeconds: count,
  hasAdjustments: z.boolean(),
});
export const attendanceReportMeta = obj({
  page: int,
  pageSize: int,
  total: count,
  totalPages: count,
  summary: obj({ present: count, late: count, absent: count, totalNetWorkSeconds: count }),
});
export const WorkingHoursRow = obj({
  employeeId: id,
  employeeCode: z.string(),
  employeeName: z.string(),
  departmentName: z.string().nullable(),
  daysScheduled: count,
  daysWorked: count,
  daysAbsent: count,
  lateDays: count,
  grossWorkSeconds: count,
  breakSeconds: count,
  netWorkSeconds: count,
  scheduledSeconds: count,
  overtimeSeconds: count,
  averageNetSecondsPerDay: count,
});
export const CameraHealthRow = obj({
  cameraId: id,
  cameraName: z.string(),
  siteName: z.string(),
  status: z.enum(['PENDING', 'CONFIGURING', 'ONLINE', 'OFFLINE', 'ERROR', 'DISABLED']),
  checks: count,
  onlineChecks: count,
  offlineChecks: count,
  errorChecks: count,
  uptimePercent: z.number().min(0).max(100).nullable(),
  lastHealthCheckAt: timestamp.nullable(),
  lastOnlineAt: timestamp.nullable(),
});
export const AuditLog = obj({
  id,
  action: z.string(),
  entityType: z.string(),
  entityId: z.string().nullable(),
  actor: obj({ id, fullName: z.string(), email: z.string() }).nullable(),
  metadata: z.unknown().nullable(),
  requestId: z.string().nullable(),
  ipAddress: z.string().nullable(),
  createdAt: timestamp,
});

// ───────────────────────── §10 health ─────────────────────────

export const HealthLive = obj({ status: z.literal('ok') });
export const HealthReady = obj({
  status: z.literal('ok'),
  checks: obj({
    database: z.literal('ok'),
    redis: z.enum(['ok', 'disabled', 'error']),
    streaming: z.enum(['ok', 'degraded', 'disabled']),
  }),
});

// ───────────────────────── checking ─────────────────────────

/**
 * Collects every deviation instead of stopping at the first one, so a single run lists all of
 * them: `const contract = new ContractCheck(); … contract.assertClean();`
 */
export class ContractCheck {
  readonly problems = new Set<string>();

  /** The value must match the contract shape exactly. */
  shape(label: string, schema: z.ZodTypeAny, value: unknown): void {
    const result = schema.safeParse(value);
    if (result.success) return;
    for (const issue of result.error.issues) {
      // Row numbers are noise: `data.7.manager` and `data.9.manager` are the same deviation.
      const where = issue.path.map((part) => (typeof part === 'number' ? '#' : part)).join('.') || '(root)';
      const keys = issue.code === 'unrecognized_keys' ? ` [${issue.keys.join(', ')}]` : '';
      this.problems.add(`${label}: ${where} — ${issue.message}${keys}`);
    }
  }

  /** Status, `X-Request-Id`, and — for a body — the contract shape. Returns the body. */
  response<T = unknown>(
    label: string,
    response: supertest.Response,
    status: number,
    schema?: z.ZodTypeAny,
  ): T {
    if (response.status !== status) {
      throw new Error(
        `${label}: expected HTTP ${status}, got ${response.status} ${JSON.stringify(response.body).slice(0, 600)}`,
      );
    }
    if (!/^req_/.test(String(response.headers['x-request-id'] ?? ''))) {
      this.problems.add(`${label}: X-Request-Id header is missing`);
    }
    if (status === 204) {
      if (response.text !== '') this.problems.add(`${label}: a 204 response must have no body`);
    } else if (schema) {
      this.shape(label, schema, response.body);
    }
    return response.body as T;
  }

  /** A non-2xx answer: the error envelope, the code, and the request id repeated in the header. */
  error(
    label: string,
    response: supertest.Response,
    status: number,
    code: string,
  ): z.infer<typeof errorEnvelope> {
    const body = this.response<z.infer<typeof errorEnvelope>>(label, response, status, errorEnvelope);
    if (body.error?.code !== code) {
      this.problems.add(`${label}: expected error code ${code}, got ${String(body.error?.code)}`);
    }
    if (body.error?.requestId !== response.headers['x-request-id']) {
      this.problems.add(`${label}: error.requestId differs from the X-Request-Id header`);
    }
    if (code === 'VALIDATION_ERROR') {
      this.shape(`${label} details`, z.array(validationDetail).min(1), body.error?.details);
    }
    return body;
  }

  note(problem: string): void {
    this.problems.add(problem);
  }

  assertClean(): void {
    if (this.problems.size > 0) {
      throw new Error(`Contract deviations:\n  - ${[...this.problems].join('\n  - ')}`);
    }
  }
}
