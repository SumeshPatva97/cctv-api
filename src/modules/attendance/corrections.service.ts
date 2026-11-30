import type { Prisma } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import { hasPermission, type Principal } from '../../common/auth/principal';
import { employeeScopeWhere, isEmployeeInScope } from '../../common/auth/scope';
import { isUniqueViolation, prisma, type DbClient } from '../../common/db/prisma';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableError,
  ValidationError,
} from '../../common/errors';
import { clock } from '../../common/utils/clock';
import { isoToDbDate, localDateOf, toLocalDate } from '../../common/utils/dates';
import { paginated, toSkipTake, type PaginatedResponse } from '../../common/validation';
import {
  applyChange,
  planChange,
  planDayId,
  planWorkDate,
  type ApplyChangeResult,
} from './attendance.changes';
import { toCorrectionDto } from './attendance.mappers';
import {
  ATTENDANCE_TX,
  correctionInclude,
  loadEmployeeContext,
  lockEmployee,
  type CorrectionRecord,
} from './attendance.repository';
import type {
  CorrectionChange,
  CorrectionRequestDto,
  CreateCorrectionBody,
  ListCorrectionsQuery,
} from './attendance.schema';
import { loadRequesters, requireOwnEmployeeId } from './attendance.service';

/**
 * Correction requests: an employee asks for a change to their own attendance; a reviewer with
 * `corrections:review` whose scope includes the employee — and who is not the employee — approves
 * or rejects it. Approval applies the change through the shared `applyChange` service.
 */

async function toDto(db: DbClient, request: CorrectionRecord): Promise<CorrectionRequestDto> {
  return toCorrectionDto(request, await loadRequesters(db, [request]));
}

async function organizationTimezone(organizationId: string): Promise<string> {
  const organization = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { timezone: true },
  });
  return organization?.timezone ?? 'UTC';
}

// ───────────────────────── create ─────────────────────────

export async function createCorrection(
  principal: Principal,
  body: CreateCorrectionBody,
): Promise<CorrectionRequestDto> {
  const employeeId = requireOwnEmployeeId(principal);
  const now = clock.now();

  return prisma.$transaction(async (tx) => {
    const employee = await loadEmployeeContext(tx, principal.organizationId, employeeId);
    if (!employee) throw new NotFoundError('Employee not found');
    if (body.localWorkDate > localDateOf(now, employee.zone)) {
      throw new ValidationError([{ path: 'localWorkDate', message: 'Must not be in the future' }]);
    }

    // Reject requests that could never be applied (unknown session, overlap, future time, …).
    const plan = await planChange(tx, employee, body.change, now);
    const workDate = planWorkDate(plan);
    if (workDate !== body.localWorkDate) {
      throw new UnprocessableError(`The requested change belongs to work date ${workDate}`, [
        { path: 'localWorkDate', message: `The change refers to work date ${workDate}` },
      ]);
    }
    const existingDayId =
      planDayId(plan) ??
      (
        await tx.attendanceDay.findUnique({
          where: { employeeId_localWorkDate: { employeeId, localWorkDate: isoToDbDate(workDate) } },
          select: { id: true },
        })
      )?.id ??
      null;

    const created = await tx.correctionRequest.create({
      data: {
        organizationId: principal.organizationId,
        employeeId,
        attendanceDayId: existingDayId,
        localWorkDate: isoToDbDate(workDate),
        type: body.change.type,
        requestedChange: body.change,
        reason: body.reason,
        requestedById: principal.userId,
      },
      include: correctionInclude,
    });
    await audit.record(tx, {
      action: 'correction.requested',
      entityType: 'correction_request',
      entityId: created.id,
      metadata: { employeeId, localWorkDate: workDate, type: created.type, reason: created.reason },
    });
    return toDto(tx, created);
  });
}

// ───────────────────────── read ─────────────────────────

export async function listCorrections(
  principal: Principal,
  query: ListCorrectionsQuery,
): Promise<PaginatedResponse<CorrectionRequestDto>> {
  const empty = () =>
    paginated<CorrectionRequestDto>([], { page: query.page, pageSize: query.pageSize, total: 0 });
  let who: Prisma.CorrectionRequestWhereInput;

  if (query.scope === 'review') {
    if (!hasPermission(principal, 'corrections:review')) throw new ForbiddenError();
    const scope = employeeScopeWhere(principal, 'corrections:review');
    if (!scope) return empty();
    who = {
      // The review queue never contains the reviewer's own requests — they cannot act on them.
      employee: { AND: [scope, ...(principal.employeeId ? [{ id: { not: principal.employeeId } }] : [])] },
      ...(query.employeeId ? { employeeId: query.employeeId } : {}),
    };
  } else {
    if (!hasPermission(principal, 'attendance:self')) throw new ForbiddenError();
    who = { employeeId: requireOwnEmployeeId(principal) };
  }

  const zone = query.from || query.to ? await organizationTimezone(principal.organizationId) : 'UTC';
  const from = query.from ? toLocalDate(query.from, zone) : null;
  const to = query.to ? toLocalDate(query.to, zone) : null;
  const where: Prisma.CorrectionRequestWhereInput = {
    organizationId: principal.organizationId,
    ...who,
    ...(query.status ? { status: query.status } : {}),
    ...(from || to
      ? {
          localWorkDate: {
            ...(from ? { gte: isoToDbDate(from) } : {}),
            ...(to ? { lte: isoToDbDate(to) } : {}),
          },
        }
      : {}),
  };
  const [requests, total] = await Promise.all([
    prisma.correctionRequest.findMany({
      where,
      include: correctionInclude,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      ...toSkipTake(query),
    }),
    prisma.correctionRequest.count({ where }),
  ]);
  const requesters = await loadRequesters(prisma, requests);
  return paginated(
    requests.map((request) => toCorrectionDto(request, requesters)),
    { page: query.page, pageSize: query.pageSize, total },
  );
}

const notFound = () => new NotFoundError('Correction request not found');

async function load(db: DbClient, principal: Principal, id: string): Promise<CorrectionRecord> {
  const request = await db.correctionRequest.findFirst({
    where: { id, organizationId: principal.organizationId },
    include: correctionInclude,
  });
  if (!request) throw notFound();
  return request;
}

const isOwner = (principal: Principal, request: CorrectionRecord): boolean =>
  request.requestedById === principal.userId ||
  (principal.employeeId !== null && request.employeeId === principal.employeeId);

/** Visible to its owner and to reviewers whose scope includes the employee; 404 for everyone else. */
export async function getCorrection(principal: Principal, id: string): Promise<CorrectionRequestDto> {
  const request = await load(prisma, principal, id);
  const visible =
    isOwner(principal, request) ||
    (await isEmployeeInScope(prisma, principal, 'corrections:review', request.employeeId));
  if (!visible) throw notFound();
  return toDto(prisma, request);
}

// ───────────────────────── review ─────────────────────────

/** Loads a request the caller may REVIEW: in scope (else 404) and not their own (else 403). */
async function loadForReview(db: DbClient, principal: Principal, id: string): Promise<CorrectionRecord> {
  const request = await load(db, principal, id);
  if (!(await isEmployeeInScope(db, principal, 'corrections:review', request.employeeId))) throw notFound();
  if (isOwner(principal, request)) {
    throw new ForbiddenError('You cannot review your own correction request');
  }
  return request;
}

const alreadyDecided = (status: string) =>
  new ConflictError(`This correction request is already ${status.toLowerCase()}`);

/**
 * PENDING → `status`, atomically. Of two simultaneous decisions exactly one updates the row;
 * the other sees zero rows changed and gets 409.
 */
async function decide(
  tx: Prisma.TransactionClient,
  request: CorrectionRecord,
  data: Prisma.CorrectionRequestUncheckedUpdateManyInput,
): Promise<void> {
  const updated = await tx.correctionRequest.updateMany({
    where: { id: request.id, status: 'PENDING' },
    data,
  });
  if (updated.count !== 1) {
    const current = await tx.correctionRequest.findUnique({
      where: { id: request.id },
      select: { status: true },
    });
    throw alreadyDecided(current?.status ?? request.status);
  }
}

export async function approveCorrection(
  principal: Principal,
  id: string,
  note: string | undefined,
): Promise<{ correction: CorrectionRequestDto; result: ApplyChangeResult }> {
  const now = clock.now();
  try {
    return await prisma.$transaction(async (tx) => {
      const request = await loadForReview(tx, principal, id);
      if (request.status !== 'PENDING') throw alreadyDecided(request.status);
      await lockEmployee(tx, request.employeeId);
      await decide(tx, request, {
        status: 'APPROVED',
        reviewedById: principal.userId,
        reviewedAt: now,
        reviewNote: note ?? null,
      });

      const employee = await loadEmployeeContext(tx, principal.organizationId, request.employeeId);
      if (!employee) throw notFound();
      // Validation runs again against today's data; if the change no longer applies the whole
      // transaction rolls back and the request stays PENDING.
      const result = await applyChange(tx, {
        employee,
        change: request.requestedChange as CorrectionChange,
        reason: request.reason,
        actorUserId: principal.userId,
        now,
        correctionRequestId: request.id,
      });
      await tx.correctionRequest.update({
        where: { id: request.id },
        data: { attendanceDayId: result.attendanceDayId },
      });
      await audit.record(tx, {
        action: 'correction.approved',
        entityType: 'correction_request',
        entityId: request.id,
        metadata: { employeeId: request.employeeId, type: request.type, note: note ?? null, ...result },
      });
      return { correction: await toDto(tx, await load(tx, principal, id)), result };
    }, ATTENDANCE_TX);
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new ConflictError('The change conflicts with another open session or break of this employee');
    }
    throw error;
  }
}

export async function rejectCorrection(
  principal: Principal,
  id: string,
  note: string,
): Promise<CorrectionRequestDto> {
  return prisma.$transaction(async (tx) => {
    const request = await loadForReview(tx, principal, id);
    if (request.status !== 'PENDING') throw alreadyDecided(request.status);
    await decide(tx, request, {
      status: 'REJECTED',
      reviewedById: principal.userId,
      reviewedAt: clock.now(),
      reviewNote: note,
    });
    await audit.record(tx, {
      action: 'correction.rejected',
      entityType: 'correction_request',
      entityId: request.id,
      metadata: { employeeId: request.employeeId, type: request.type, note },
    });
    return toDto(tx, await load(tx, principal, id));
  });
}

/** Only the owner can cancel, and only while the request is PENDING. */
export async function cancelCorrection(principal: Principal, id: string): Promise<CorrectionRequestDto> {
  return prisma.$transaction(async (tx) => {
    const request = await load(tx, principal, id);
    if (!isOwner(principal, request)) {
      // A reviewer can see the request but cannot cancel it; anyone else must not learn it exists.
      if (await isEmployeeInScope(tx, principal, 'corrections:review', request.employeeId)) {
        throw new ForbiddenError('Only the requester can cancel a correction request');
      }
      throw notFound();
    }
    if (request.status !== 'PENDING') throw alreadyDecided(request.status);
    await decide(tx, request, { status: 'CANCELLED' });
    await audit.record(tx, {
      action: 'correction.cancelled',
      entityType: 'correction_request',
      entityId: request.id,
      metadata: { employeeId: request.employeeId, type: request.type },
    });
    return toDto(tx, await load(tx, principal, id));
  });
}
