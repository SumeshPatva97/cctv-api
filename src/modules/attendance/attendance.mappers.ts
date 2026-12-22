import type { Break } from '@prisma/client';
import { dbDateToIso } from '../../common/utils/dates';
import { toJsonObject } from '../../common/validation';
import type { CorrectionRecord, DayRecord, EventRecord, SessionRecord } from './attendance.repository';
import type {
  AttendanceDayDto,
  AttendanceEventDto,
  BreakDto,
  CorrectionRequestDto,
  WorkSessionDto,
} from './attendance.schema';

/** Database rows → contract DTOs (docs/API-CONTRACT.md §6). */

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);
const seconds = (start: Date, end: Date | null): number | null =>
  end ? Math.max(0, Math.floor((end.getTime() - start.getTime()) / 1000)) : null;

export function toBreakDto(item: Break): BreakDto {
  return {
    id: item.id,
    workSessionId: item.workSessionId,
    breakType: item.breakType,
    startedAt: item.startedAt.toISOString(),
    endedAt: iso(item.endedAt),
    durationSeconds: seconds(item.startedAt, item.endedAt),
  };
}

export function toSessionDto(session: SessionRecord): WorkSessionDto {
  return {
    id: session.id,
    startedAt: session.startedAt.toISOString(),
    endedAt: iso(session.endedAt),
    source: session.source,
    siteId: session.siteId,
    voidedAt: iso(session.voidedAt),
    durationSeconds: seconds(session.startedAt, session.endedAt),
    breaks: session.breaks.map(toBreakDto),
  };
}

export function toDayDto(day: DayRecord): AttendanceDayDto {
  return {
    id: day.id,
    employeeId: day.employeeId,
    employee: {
      id: day.employee.id,
      employeeCode: day.employee.employeeCode,
      firstName: day.employee.firstName,
      lastName: day.employee.lastName,
      departmentId: day.employee.departmentId,
      departmentName: day.employee.department?.name ?? null,
    },
    localWorkDate: dbDateToIso(day.localWorkDate),
    timezone: day.timezone,
    shift: day.shift
      ? {
          id: day.shift.id,
          name: day.shift.name,
          startLocalTime: day.shift.startLocalTime,
          endLocalTime: day.shift.endLocalTime,
        }
      : null,
    status: day.status,
    firstCheckInAt: iso(day.firstCheckInAt),
    lastCheckOutAt: iso(day.lastCheckOutAt),
    isLate: day.isLate,
    lateMinutes: day.lateMinutes,
    grossWorkSeconds: day.grossWorkSeconds,
    breakSeconds: day.breakSeconds,
    deductedBreakSeconds: day.deductedBreakSeconds,
    netWorkSeconds: day.netWorkSeconds,
    flaggedForReview: day.flaggedForReview,
    flagReason: day.flagReason,
    hasAdjustments: day.hasAdjustments,
    createdAt: day.createdAt.toISOString(),
    updatedAt: day.updatedAt.toISOString(),
  };
}

export function toEventDto(event: EventRecord): AttendanceEventDto {
  return {
    id: event.id,
    eventType: event.eventType,
    occurredAt: event.occurredAt.toISOString(),
    receivedAt: event.receivedAt.toISOString(),
    clientReportedAt: iso(event.clientReportedAt),
    source: event.source,
    actor: event.actor,
    note: event.note,
    metadata: toJsonObject(event.metadata),
  };
}

export function toCorrectionDto(
  request: CorrectionRecord,
  requesters: ReadonlyMap<string, { id: string; fullName: string }>,
): CorrectionRequestDto {
  return {
    id: request.id,
    employeeId: request.employeeId,
    employee: {
      id: request.employee.id,
      employeeCode: request.employee.employeeCode,
      firstName: request.employee.firstName,
      lastName: request.employee.lastName,
    },
    attendanceDayId: request.attendanceDayId,
    localWorkDate: dbDateToIso(request.localWorkDate),
    type: request.type,
    requestedChange: request.requestedChange as CorrectionRequestDto['requestedChange'],
    reason: request.reason,
    status: request.status,
    requestedBy: requesters.get(request.requestedById) ?? {
      id: request.requestedById,
      fullName: 'Unknown user',
    },
    reviewedBy: request.reviewedBy,
    reviewedAt: iso(request.reviewedAt),
    reviewNote: request.reviewNote,
    createdAt: request.createdAt.toISOString(),
    updatedAt: request.updatedAt.toISOString(),
  };
}
