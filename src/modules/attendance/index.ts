import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { attendanceRouter } from './attendance.routes';
import {
  adjustmentBodySchema,
  approveCorrectionBodySchema,
  attendanceDayDetailSchema,
  attendanceDaySchema,
  attendanceParamsSchema,
  attendanceSummarySchema,
  attendanceTodaySchema,
  breakEndBodySchema,
  breakStartBodySchema,
  checkInBodySchema,
  checkOutBodySchema,
  correctionParamsSchema,
  correctionRequestSchema,
  createCorrectionBodySchema,
  listAttendanceQuerySchema,
  listCorrectionsQuerySchema,
  myAttendanceQuerySchema,
  mySummaryQuerySchema,
  rejectCorrectionBodySchema,
} from './attendance.schema';

const tags = ['Attendance'];
const correctionTags = ['Attendance corrections'];
const actionNote =
  'The server clock is authoritative; `clientTime` is stored as context only. Requires `Idempotency-Key`: ' +
  'the same key and body replays the original response (`Idempotency-Replayed: true`).';

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/attendance/me/today',
    operationId: 'getMyAttendanceToday',
    tags,
    summary: 'Own current attendance state, live totals and allowed actions',
    auth: 'session',
    permission: 'attendance:self',
    response: { status: 200, data: attendanceTodaySchema },
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/attendance/me',
    operationId: 'listMyAttendance',
    tags,
    summary: 'Own attendance days (default: last 30 days)',
    auth: 'session',
    permission: 'attendance:self',
    request: { query: myAttendanceQuerySchema },
    response: { status: 200, list: attendanceDaySchema },
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/attendance/me/summary',
    operationId: 'getMyAttendanceSummary',
    tags,
    summary: 'Own totals for a date range (default: last 30 days, at most 366 days)',
    auth: 'session',
    permission: 'attendance:self',
    request: { query: mySummaryQuerySchema },
    response: { status: 200, data: attendanceSummarySchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/attendance/check-in',
    operationId: 'checkIn',
    tags,
    summary: 'Check in (starts a work session)',
    description: actionNote,
    auth: 'session',
    permission: 'attendance:self',
    idempotent: true,
    request: { body: checkInBodySchema },
    response: { status: 201, data: attendanceTodaySchema },
    errors: ['INVALID_STATE_TRANSITION', 'FORBIDDEN', 'UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/attendance/check-out',
    operationId: 'checkOut',
    tags,
    summary: 'Check out (ends the open work session; an open break ends at the same instant)',
    description: actionNote,
    auth: 'session',
    permission: 'attendance:self',
    idempotent: true,
    request: { body: checkOutBodySchema },
    response: { status: 200, data: attendanceTodaySchema },
    errors: ['INVALID_STATE_TRANSITION', 'FORBIDDEN'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/attendance/breaks/start',
    operationId: 'startBreak',
    tags,
    summary: 'Start a break',
    description: actionNote,
    auth: 'session',
    permission: 'attendance:self',
    idempotent: true,
    request: { body: breakStartBodySchema },
    response: { status: 201, data: attendanceTodaySchema },
    errors: ['INVALID_STATE_TRANSITION', 'FORBIDDEN'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/attendance/breaks/end',
    operationId: 'endBreak',
    tags,
    summary: 'End the open break',
    description: actionNote,
    auth: 'session',
    permission: 'attendance:self',
    idempotent: true,
    request: { body: breakEndBodySchema },
    response: { status: 200, data: attendanceTodaySchema },
    errors: ['INVALID_STATE_TRANSITION', 'FORBIDDEN'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/attendance',
    operationId: 'listAttendance',
    tags,
    summary: 'List attendance days of employees within the caller’s data scope',
    auth: 'session',
    permission: 'attendance:read',
    request: { query: listAttendanceQuerySchema },
    response: { status: 200, list: attendanceDaySchema },
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/attendance/{attendanceId}',
    operationId: 'getAttendanceDay',
    tags,
    summary: 'Attendance day with sessions, breaks, raw events and corrections',
    description: 'Readable with `attendance:read` in scope, or when the day is the caller’s own.',
    auth: 'session',
    permission: ['attendance:read', 'attendance:self'],
    request: { params: attendanceParamsSchema },
    response: { status: 200, data: attendanceDayDetailSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/attendance/adjustments',
    operationId: 'createAttendanceAdjustment',
    tags,
    summary: 'Admin adjustment of an employee’s attendance',
    description:
      'Appends an `ADMIN_ADJUSTMENT` event with before/after values, recalculates the affected day(s) and ' +
      'writes an audit row. Overlap with another session → `409 CONFLICT`; other rule violations → `422`.',
    auth: 'session',
    permission: 'attendance:manage',
    request: { body: adjustmentBodySchema },
    response: { status: 201, data: attendanceDayDetailSchema },
    errors: ['CONFLICT', 'UNPROCESSABLE'],
  });

  registerApiPath(registry, {
    method: 'get',
    path: '/attendance/corrections',
    operationId: 'listCorrections',
    tags: correctionTags,
    summary: 'List correction requests',
    description:
      '`scope=mine` (default, `attendance:self`) or `scope=review` (`corrections:review`, within scope).',
    auth: 'session',
    permission: ['attendance:self', 'corrections:review'],
    request: { query: listCorrectionsQuerySchema },
    response: { status: 200, list: correctionRequestSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/attendance/corrections',
    operationId: 'createCorrection',
    tags: correctionTags,
    summary: 'Request a correction of own attendance',
    auth: 'session',
    permission: 'attendance:self',
    request: { body: createCorrectionBodySchema },
    response: { status: 201, data: correctionRequestSchema },
    errors: ['CONFLICT', 'UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/attendance/corrections/{id}',
    operationId: 'getCorrection',
    tags: correctionTags,
    summary: 'Get a correction request (owner, or reviewer in scope)',
    auth: 'session',
    permission: ['attendance:self', 'corrections:review'],
    request: { params: correctionParamsSchema },
    response: { status: 200, data: correctionRequestSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/attendance/corrections/{id}/approve',
    operationId: 'approveCorrection',
    tags: correctionTags,
    summary: 'Approve a pending request and apply its change',
    description: 'Never one’s own request (`403`). Not PENDING → `409`.',
    auth: 'session',
    permission: 'corrections:review',
    request: { params: correctionParamsSchema, body: approveCorrectionBodySchema },
    response: { status: 200, data: correctionRequestSchema },
    errors: ['CONFLICT', 'UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/attendance/corrections/{id}/reject',
    operationId: 'rejectCorrection',
    tags: correctionTags,
    summary: 'Reject a pending request (note required)',
    auth: 'session',
    permission: 'corrections:review',
    request: { params: correctionParamsSchema, body: rejectCorrectionBodySchema },
    response: { status: 200, data: correctionRequestSchema },
    errors: ['CONFLICT'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/attendance/corrections/{id}/cancel',
    operationId: 'cancelCorrection',
    tags: correctionTags,
    summary: 'Cancel an own pending request',
    auth: 'session',
    permission: 'attendance:self',
    request: { params: correctionParamsSchema },
    response: { status: 200, data: correctionRequestSchema },
    errors: ['CONFLICT'],
  });
}

export const attendanceModule: ModuleDefinition = {
  name: 'attendance',
  basePath: '/attendance',
  router: attendanceRouter,
  registerOpenApi,
};
