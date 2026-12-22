import type { Prisma } from '@prisma/client';
import { DateTime } from 'luxon';
import type { Principal } from '../../common/auth/principal';
import { prisma } from '../../common/db/prisma';
import { ValidationError } from '../../common/errors';
import { paginated, toJsonObject, toSkipTake, type PaginatedResponse } from '../../common/validation';
import * as repository from './audit.repository';
import type { AuditLogRecord } from './audit.repository';
import type { AuditLogDto, ListAuditLogsQuery } from './audit.schema';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export function toAuditLogDto(row: AuditLogRecord): AuditLogDto {
  return {
    id: row.id,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    actor: row.actor,
    metadata: toJsonObject(row.metadata),
    requestId: row.requestId,
    ipAddress: row.ipAddress,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Lower bound (inclusive) for `from`, exclusive upper bound for `to`. A bare date means the
 * whole local day in the organization's timezone.
 */
function resolveBound(value: string, timezone: string, bound: 'from' | 'to'): Date {
  if (DATE_ONLY.test(value)) {
    const day = DateTime.fromISO(value, { zone: timezone });
    if (!day.isValid) throw new ValidationError([{ path: bound, message: 'Must be a valid calendar date' }]);
    return (bound === 'from' ? day.startOf('day') : day.plus({ days: 1 }).startOf('day')).toJSDate();
  }
  return new Date(value);
}

export async function listAuditLogs(
  principal: Principal,
  query: ListAuditLogsQuery,
): Promise<PaginatedResponse<AuditLogDto>> {
  const createdAt: Prisma.DateTimeFilter = {};
  if (query.from !== undefined || query.to !== undefined) {
    const timezone = await repository.organizationTimezone(prisma, principal.organizationId);
    if (query.from !== undefined) createdAt.gte = resolveBound(query.from, timezone, 'from');
    if (query.to !== undefined) {
      const upper = resolveBound(query.to, timezone, 'to');
      if (DATE_ONLY.test(query.to)) createdAt.lt = upper;
      else createdAt.lte = upper;
    }
  }

  const where: Prisma.AuditLogWhereInput = {
    organizationId: principal.organizationId,
    ...(Object.keys(createdAt).length > 0 ? { createdAt } : {}),
    ...(query.actorUserId ? { actorUserId: query.actorUserId } : {}),
    ...(query.action ? { action: query.action } : {}),
    ...(query.entityType ? { entityType: query.entityType } : {}),
    ...(query.entityId ? { entityId: query.entityId } : {}),
    ...(query.q
      ? {
          OR: [
            { action: { contains: query.q, mode: 'insensitive' } },
            { entityType: { contains: query.q, mode: 'insensitive' } },
            { entityId: { contains: query.q, mode: 'insensitive' } },
            { requestId: { contains: query.q, mode: 'insensitive' } },
            { actor: { is: { fullName: { contains: query.q, mode: 'insensitive' } } } },
            { actor: { is: { email: { contains: query.q, mode: 'insensitive' } } } },
          ],
        }
      : {}),
  };

  const [rows, total] = await Promise.all([
    repository.findMany(prisma, {
      where,
      orderBy: [{ createdAt: query.sort.direction }, { id: query.sort.direction }],
      ...toSkipTake(query),
    }),
    repository.count(prisma, where),
  ]);
  return paginated(rows.map(toAuditLogDto), { page: query.page, pageSize: query.pageSize, total });
}
