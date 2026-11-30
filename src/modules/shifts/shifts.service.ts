import type { Prisma, Shift } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import type { Principal } from '../../common/auth/principal';
import { isUniqueViolation, prisma, type DbClient } from '../../common/db/prisma';
import { ConflictError, NotFoundError, ValidationError } from '../../common/errors';
import { clock } from '../../common/utils/clock';
import { isoToDbDate, localDateOf } from '../../common/utils/dates';
import { paginated, toSkipTake, type PaginatedResponse } from '../../common/validation';
import { DEFAULT_BREAK_POLICY, isOvernight, parseBreakPolicy, scheduledMinutes } from './shifts.rules';
import type { CreateShiftBody, ListShiftsQuery, ShiftDto, UpdateShiftBody } from './shifts.schema';

export function toShiftDto(shift: Shift, assignedEmployeeCount: number): ShiftDto {
  return {
    id: shift.id,
    name: shift.name,
    startLocalTime: shift.startLocalTime,
    endLocalTime: shift.endLocalTime,
    isOvernight: isOvernight(shift),
    workDays: [...shift.workDays].sort((a, b) => a - b),
    lateGraceMinutes: shift.lateGraceMinutes,
    breakPolicy: parseBreakPolicy(shift.breakPolicy),
    scheduledMinutes: scheduledMinutes(shift),
    assignedEmployeeCount,
    status: shift.status,
    createdAt: shift.createdAt.toISOString(),
    updatedAt: shift.updatedAt.toISOString(),
  };
}

const auditView = (shift: Shift) => ({
  name: shift.name,
  startLocalTime: shift.startLocalTime,
  endLocalTime: shift.endLocalTime,
  workDays: shift.workDays,
  lateGraceMinutes: shift.lateGraceMinutes,
  breakPolicy: parseBreakPolicy(shift.breakPolicy),
  status: shift.status,
});

const nameConflict = () =>
  new ConflictError('A shift with this name already exists', [{ path: 'name', message: 'Must be unique' }]);

async function organizationToday(db: DbClient, organizationId: string): Promise<Date> {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { timezone: true },
  });
  return isoToDbDate(localDateOf(clock.now(), organization?.timezone ?? 'UTC'));
}

/** Distinct employees per shift whose assignment is effective today (organization timezone). */
async function assignedCounts(
  db: DbClient,
  organizationId: string,
  shiftIds: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (shiftIds.length === 0) return counts;
  const today = await organizationToday(db, organizationId);
  const rows = await db.employeeShiftAssignment.findMany({
    where: {
      organizationId,
      shiftId: { in: shiftIds },
      effectiveFrom: { lte: today },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }],
    },
    distinct: ['shiftId', 'employeeId'],
    select: { shiftId: true },
  });
  for (const row of rows) counts.set(row.shiftId, (counts.get(row.shiftId) ?? 0) + 1);
  return counts;
}

export async function listShifts(
  principal: Principal,
  query: ListShiftsQuery,
): Promise<PaginatedResponse<ShiftDto>> {
  const where: Prisma.ShiftWhereInput = {
    organizationId: principal.organizationId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.q ? { name: { contains: query.q, mode: 'insensitive' } } : {}),
  };
  const [shifts, total] = await Promise.all([
    prisma.shift.findMany({
      where,
      orderBy: [{ [query.sort.field]: query.sort.direction }, { id: 'asc' }],
      ...toSkipTake(query),
    }),
    prisma.shift.count({ where }),
  ]);
  const counts = await assignedCounts(
    prisma,
    principal.organizationId,
    shifts.map((shift) => shift.id),
  );
  return paginated(
    shifts.map((shift) => toShiftDto(shift, counts.get(shift.id) ?? 0)),
    { page: query.page, pageSize: query.pageSize, total },
  );
}

async function load(db: DbClient, principal: Principal, shiftId: string): Promise<Shift> {
  const shift = await db.shift.findFirst({
    where: { id: shiftId, organizationId: principal.organizationId },
  });
  if (!shift) throw new NotFoundError('Shift not found');
  return shift;
}

async function dto(db: DbClient, shift: Shift): Promise<ShiftDto> {
  const counts = await assignedCounts(db, shift.organizationId, [shift.id]);
  return toShiftDto(shift, counts.get(shift.id) ?? 0);
}

export async function getShift(principal: Principal, shiftId: string): Promise<ShiftDto> {
  return dto(prisma, await load(prisma, principal, shiftId));
}

export async function createShift(principal: Principal, body: CreateShiftBody): Promise<ShiftDto> {
  try {
    return await prisma.$transaction(async (tx) => {
      const shift = await tx.shift.create({
        data: {
          organizationId: principal.organizationId,
          name: body.name,
          startLocalTime: body.startLocalTime,
          endLocalTime: body.endLocalTime,
          workDays: body.workDays,
          lateGraceMinutes: body.lateGraceMinutes ?? 10,
          breakPolicy: body.breakPolicy ?? { ...DEFAULT_BREAK_POLICY },
        },
      });
      await audit.record(tx, {
        action: 'shift.created',
        entityType: 'shift',
        entityId: shift.id,
        metadata: { after: auditView(shift) },
      });
      return toShiftDto(shift, 0);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameConflict();
    throw error;
  }
}

/** A shift with assignments that are effective today or start in the future is still in use. */
async function hasCurrentOrFutureAssignments(db: DbClient, shift: Shift): Promise<boolean> {
  const today = await organizationToday(db, shift.organizationId);
  const count = await db.employeeShiftAssignment.count({
    where: { shiftId: shift.id, OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }] },
  });
  return count > 0;
}

export async function updateShift(
  principal: Principal,
  shiftId: string,
  body: UpdateShiftBody,
): Promise<ShiftDto> {
  try {
    return await prisma.$transaction(async (tx) => {
      const before = await load(tx, principal, shiftId);
      const start = body.startLocalTime ?? before.startLocalTime;
      const end = body.endLocalTime ?? before.endLocalTime;
      if (start === end) {
        throw new ValidationError([
          { path: 'endLocalTime', message: 'End time must differ from the start time' },
        ]);
      }
      if (
        body.status === 'ARCHIVED' &&
        before.status !== 'ARCHIVED' &&
        (await hasCurrentOrFutureAssignments(tx, before))
      ) {
        throw new ConflictError('This shift still has current or future assignments and cannot be archived');
      }

      const after = await tx.shift.update({
        where: { id: before.id },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.startLocalTime !== undefined ? { startLocalTime: body.startLocalTime } : {}),
          ...(body.endLocalTime !== undefined ? { endLocalTime: body.endLocalTime } : {}),
          ...(body.workDays !== undefined ? { workDays: body.workDays } : {}),
          ...(body.lateGraceMinutes !== undefined ? { lateGraceMinutes: body.lateGraceMinutes } : {}),
          ...(body.breakPolicy !== undefined ? { breakPolicy: body.breakPolicy } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
        },
      });
      let action = 'shift.updated';
      if (after.status !== before.status)
        action = after.status === 'ARCHIVED' ? 'shift.archived' : 'shift.restored';
      await audit.record(tx, {
        action,
        entityType: 'shift',
        entityId: after.id,
        metadata: { before: auditView(before), after: auditView(after) },
      });
      return dto(tx, after);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameConflict();
    throw error;
  }
}

/** DELETE archives (never hard-deletes): attendance days keep referring to the shift. */
export async function archiveShift(principal: Principal, shiftId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const shift = await load(tx, principal, shiftId);
    if (shift.status === 'ARCHIVED') return;
    if (await hasCurrentOrFutureAssignments(tx, shift)) {
      throw new ConflictError('This shift still has current or future assignments and cannot be archived');
    }
    const after = await tx.shift.update({ where: { id: shift.id }, data: { status: 'ARCHIVED' } });
    await audit.record(tx, {
      action: 'shift.archived',
      entityType: 'shift',
      entityId: shift.id,
      metadata: { before: auditView(shift), after: auditView(after) },
    });
  });
}
