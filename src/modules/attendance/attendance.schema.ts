import {
  booleanQuerySchema,
  idParams,
  isoDateSchema,
  jsonObjectSchema,
  paginationQuerySchema,
  searchQuerySchema,
  sortSchema,
  timestampSchema,
  uuidSchema,
  z,
} from '../../common/validation';
import { BREAK_TYPES } from '../shifts/shifts.rules';

// ───────────────────────── shared pieces ─────────────────────────

/** ISO 8601 timestamp with offset, normalized to a UTC ISO string. */
const instantSchema = z
  .string()
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString())
  .openapi({ format: 'date-time', example: '2026-11-30T03:30:00.000Z' });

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

const breakTypeSchema = z.enum(BREAK_TYPES);
const sourceSchema = z.enum(['EMPLOYEE_MANUAL', 'ADMIN_MANUAL', 'SYSTEM']);
const dayStatusSchema = z.enum(['IN_PROGRESS', 'COMPLETED']);
const stateSchema = z.enum(['NOT_STARTED', 'WORKING', 'ON_BREAK', 'COMPLETED']);
const correctionStatusSchema = z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']);
const correctionTypeSchema = z.enum(['ADD_SESSION', 'EDIT_SESSION', 'VOID_SESSION', 'EDIT_BREAK']);
const reasonSchema = z.string().trim().min(5).max(500);
const noteSchema = z.string().trim().min(1).max(500);
const shiftRefSchema = z.object({
  id: uuidSchema,
  name: z.string(),
  startLocalTime: z.string(),
  endLocalTime: z.string(),
});

// ───────────────────────── resources ─────────────────────────

export const breakSchema = z
  .object({
    id: uuidSchema,
    workSessionId: uuidSchema,
    breakType: breakTypeSchema,
    startedAt: timestampSchema,
    endedAt: timestampSchema.nullable(),
    durationSeconds: z.number().int().nullable(),
  })
  .openapi('Break');
export type BreakDto = z.infer<typeof breakSchema>;

export const workSessionSchema = z
  .object({
    id: uuidSchema,
    startedAt: timestampSchema,
    endedAt: timestampSchema.nullable(),
    source: sourceSchema,
    siteId: uuidSchema.nullable(),
    voidedAt: timestampSchema.nullable(),
    durationSeconds: z.number().int().nullable(),
    breaks: z.array(breakSchema),
  })
  .openapi('WorkSession');
export type WorkSessionDto = z.infer<typeof workSessionSchema>;

export const attendanceEventSchema = z
  .object({
    id: uuidSchema,
    eventType: z.enum(['CHECK_IN', 'CHECK_OUT', 'BREAK_START', 'BREAK_END', 'ADMIN_ADJUSTMENT']),
    occurredAt: timestampSchema,
    receivedAt: timestampSchema,
    clientReportedAt: timestampSchema.nullable(),
    source: sourceSchema,
    actor: z.object({ id: uuidSchema, fullName: z.string() }).nullable(),
    note: z.string().nullable(),
    metadata: jsonObjectSchema.nullable(),
  })
  .openapi('AttendanceEvent');
export type AttendanceEventDto = z.infer<typeof attendanceEventSchema>;

export const attendanceDaySchema = z
  .object({
    id: uuidSchema,
    employeeId: uuidSchema,
    employee: z.object({
      id: uuidSchema,
      employeeCode: z.string(),
      firstName: z.string(),
      lastName: z.string(),
      departmentId: uuidSchema.nullable(),
      departmentName: z.string().nullable(),
    }),
    localWorkDate: isoDateSchema,
    timezone: z.string(),
    shift: shiftRefSchema.nullable(),
    status: dayStatusSchema,
    firstCheckInAt: timestampSchema.nullable(),
    lastCheckOutAt: timestampSchema.nullable(),
    isLate: z.boolean(),
    lateMinutes: z.number().int(),
    grossWorkSeconds: z.number().int(),
    breakSeconds: z.number().int(),
    deductedBreakSeconds: z.number().int(),
    netWorkSeconds: z.number().int(),
    flaggedForReview: z.boolean(),
    flagReason: z.string().nullable(),
    hasAdjustments: z.boolean(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .openapi('AttendanceDay');
export type AttendanceDayDto = z.infer<typeof attendanceDaySchema>;

const correctionChangeResponseSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('ADD_SESSION'), startedAt: timestampSchema, endedAt: timestampSchema }),
    z.object({
      type: z.literal('EDIT_SESSION'),
      workSessionId: uuidSchema,
      startedAt: timestampSchema.optional(),
      endedAt: timestampSchema.optional(),
    }),
    z.object({ type: z.literal('VOID_SESSION'), workSessionId: uuidSchema }),
    z.object({
      type: z.literal('EDIT_BREAK'),
      breakId: uuidSchema,
      startedAt: timestampSchema.optional(),
      endedAt: timestampSchema.optional(),
    }),
  ])
  .openapi('CorrectionChange');

export const correctionRequestSchema = z
  .object({
    id: uuidSchema,
    employeeId: uuidSchema,
    employee: z.object({
      id: uuidSchema,
      employeeCode: z.string(),
      firstName: z.string(),
      lastName: z.string(),
    }),
    attendanceDayId: uuidSchema.nullable(),
    localWorkDate: isoDateSchema,
    type: correctionTypeSchema,
    requestedChange: correctionChangeResponseSchema,
    reason: z.string(),
    status: correctionStatusSchema,
    requestedBy: z.object({ id: uuidSchema, fullName: z.string() }),
    reviewedBy: z.object({ id: uuidSchema, fullName: z.string() }).nullable(),
    reviewedAt: timestampSchema.nullable(),
    reviewNote: z.string().nullable(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .openapi('CorrectionRequest');
export type CorrectionRequestDto = z.infer<typeof correctionRequestSchema>;

export const attendanceDayDetailSchema = attendanceDaySchema
  .extend({
    sessions: z.array(workSessionSchema),
    events: z.array(attendanceEventSchema),
    corrections: z.array(correctionRequestSchema),
  })
  .openapi('AttendanceDayDetail');
export type AttendanceDayDetailDto = z.infer<typeof attendanceDayDetailSchema>;

export const attendanceTodaySchema = z
  .object({
    state: stateSchema,
    serverTime: timestampSchema,
    timezone: z.string(),
    localDate: isoDateSchema.openapi({ description: 'The work date the current state refers to' }),
    shift: shiftRefSchema.extend({ lateGraceMinutes: z.number().int() }).nullable(),
    day: attendanceDaySchema.nullable().openapi({
      description: 'Stored totals (completed sessions only); the live* fields include the running session',
    }),
    openSession: workSessionSchema.nullable(),
    openBreak: breakSchema.nullable(),
    liveGrossWorkSeconds: z.number().int(),
    liveBreakSeconds: z.number().int(),
    liveNetWorkSeconds: z.number().int(),
    allowedActions: z.array(z.enum(['CHECK_IN', 'CHECK_OUT', 'BREAK_START', 'BREAK_END'])),
  })
  .openapi('AttendanceToday');
export type AttendanceTodayDto = z.infer<typeof attendanceTodaySchema>;

export const attendanceSummarySchema = z
  .object({
    from: isoDateSchema,
    to: isoDateSchema,
    daysWorked: z.number().int(),
    lateDays: z.number().int(),
    grossWorkSeconds: z.number().int(),
    breakSeconds: z.number().int(),
    netWorkSeconds: z.number().int(),
    scheduledSeconds: z.number().int(),
    days: z.array(
      z.object({
        localWorkDate: isoDateSchema,
        netWorkSeconds: z.number().int(),
        isLate: z.boolean(),
        status: dayStatusSchema,
      }),
    ),
  })
  .openapi('AttendanceSummary');
export type AttendanceSummaryDto = z.infer<typeof attendanceSummarySchema>;

// ───────────────────────── action bodies ─────────────────────────

const clientTimeSchema = instantSchema.optional().openapi({
  description:
    'Client clock at the time of the action. Stored as context only; the server clock is authoritative.',
});

export const checkInBodySchema = z
  .object({ clientTime: clientTimeSchema, siteId: uuidSchema.optional(), note: noteSchema.optional() })
  .strict()
  .openapi('CheckInRequest');
export type CheckInBody = z.infer<typeof checkInBodySchema>;

export const checkOutBodySchema = z
  .object({ clientTime: clientTimeSchema, note: noteSchema.optional() })
  .strict()
  .openapi('CheckOutRequest');
export type CheckOutBody = z.infer<typeof checkOutBodySchema>;

export const breakStartBodySchema = z
  .object({ breakType: breakTypeSchema.default('REST'), clientTime: clientTimeSchema })
  .strict()
  .openapi('BreakStartRequest');
export type BreakStartBody = z.infer<typeof breakStartBodySchema>;

export const breakEndBodySchema = z
  .object({ clientTime: clientTimeSchema })
  .strict()
  .openapi('BreakEndRequest');
export type BreakEndBody = z.infer<typeof breakEndBodySchema>;

// ───────────────────────── corrections and adjustments ─────────────────────────

export const correctionChangeSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('ADD_SESSION'), startedAt: instantSchema, endedAt: instantSchema }).strict(),
    z
      .object({
        type: z.literal('EDIT_SESSION'),
        workSessionId: uuidSchema,
        startedAt: instantSchema.optional(),
        endedAt: instantSchema.optional(),
      })
      .strict(),
    z.object({ type: z.literal('VOID_SESSION'), workSessionId: uuidSchema }).strict(),
    z
      .object({
        type: z.literal('EDIT_BREAK'),
        breakId: uuidSchema,
        startedAt: instantSchema.optional(),
        endedAt: instantSchema.optional(),
      })
      .strict(),
  ])
  .superRefine((change, ctx) => {
    if (change.type === 'ADD_SESSION' && change.endedAt <= change.startedAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endedAt'],
        message: 'End time must be after the start time',
      });
    }
    if (
      (change.type === 'EDIT_SESSION' || change.type === 'EDIT_BREAK') &&
      change.startedAt === undefined &&
      change.endedAt === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['startedAt'],
        message: 'Provide startedAt and/or endedAt',
      });
    }
    if (
      (change.type === 'EDIT_SESSION' || change.type === 'EDIT_BREAK') &&
      change.startedAt !== undefined &&
      change.endedAt !== undefined &&
      change.endedAt <= change.startedAt
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endedAt'],
        message: 'End time must be after the start time',
      });
    }
  })
  .openapi('CorrectionChangeRequest');
export type CorrectionChange = z.infer<typeof correctionChangeSchema>;

export const createCorrectionBodySchema = z
  .object({ localWorkDate: isoDateSchema, change: correctionChangeSchema, reason: reasonSchema })
  .strict()
  .openapi('CreateCorrectionRequest');
export type CreateCorrectionBody = z.infer<typeof createCorrectionBodySchema>;

export const adjustmentBodySchema = z
  .object({ employeeId: uuidSchema, change: correctionChangeSchema, reason: reasonSchema })
  .strict()
  .openapi('AttendanceAdjustmentRequest');
export type AdjustmentBody = z.infer<typeof adjustmentBodySchema>;

export const approveCorrectionBodySchema = z
  .object({ note: noteSchema.optional() })
  .strict()
  .openapi('ApproveCorrectionRequest');
export type ApproveCorrectionBody = z.infer<typeof approveCorrectionBodySchema>;

export const rejectCorrectionBodySchema = z
  .object({ note: noteSchema })
  .strict()
  .openapi('RejectCorrectionRequest');
export type RejectCorrectionBody = z.infer<typeof rejectCorrectionBodySchema>;

// ───────────────────────── params and queries ─────────────────────────

export const attendanceParamsSchema = idParams('attendanceId');
export type AttendanceParams = z.infer<typeof attendanceParamsSchema>;
export const correctionParamsSchema = idParams('id');
export type CorrectionParams = z.infer<typeof correctionParamsSchema>;

export const myAttendanceQuerySchema = paginationQuerySchema.extend({
  from: dateFilterSchema.optional(),
  to: dateFilterSchema.optional(),
});
export type MyAttendanceQuery = z.infer<typeof myAttendanceQuerySchema>;

export const mySummaryQuerySchema = z.object({
  from: dateFilterSchema.optional(),
  to: dateFilterSchema.optional(),
});
export type MySummaryQuery = z.infer<typeof mySummaryQuerySchema>;

export const listAttendanceQuerySchema = paginationQuerySchema.extend({
  sort: sortSchema(['localWorkDate', 'netWorkSeconds'], 'localWorkDate:desc'),
  q: searchQuerySchema,
  from: dateFilterSchema.optional(),
  to: dateFilterSchema.optional(),
  employeeId: uuidSchema.optional(),
  departmentId: uuidSchema.optional(),
  siteId: uuidSchema.optional(),
  status: dayStatusSchema.optional(),
  isLate: booleanQuerySchema.optional(),
  flagged: booleanQuerySchema.optional(),
});
export type ListAttendanceQuery = z.infer<typeof listAttendanceQuerySchema>;

export const listCorrectionsQuerySchema = paginationQuerySchema.extend({
  scope: z.enum(['mine', 'review']).default('mine'),
  status: correctionStatusSchema.optional(),
  employeeId: uuidSchema.optional(),
  from: dateFilterSchema.optional(),
  to: dateFilterSchema.optional(),
});
export type ListCorrectionsQuery = z.infer<typeof listCorrectionsQuerySchema>;
