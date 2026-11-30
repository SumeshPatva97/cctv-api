import type { Prisma } from '@prisma/client';
import type { DbClient } from '../../common/db/prisma';

export const auditLogInclude = {
  actor: { select: { id: true, fullName: true, email: true } },
} satisfies Prisma.AuditLogInclude;

export type AuditLogRecord = Prisma.AuditLogGetPayload<{ include: typeof auditLogInclude }>;

export function findMany(
  db: DbClient,
  args: {
    where: Prisma.AuditLogWhereInput;
    orderBy: Prisma.AuditLogOrderByWithRelationInput[];
    skip: number;
    take: number;
  },
): Promise<AuditLogRecord[]> {
  return db.auditLog.findMany({ ...args, include: auditLogInclude });
}

export function count(db: DbClient, where: Prisma.AuditLogWhereInput): Promise<number> {
  return db.auditLog.count({ where });
}

export async function organizationTimezone(db: DbClient, organizationId: string): Promise<string> {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { timezone: true },
  });
  return organization?.timezone ?? 'UTC';
}
