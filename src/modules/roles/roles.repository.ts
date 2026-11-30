import type { Prisma } from '@prisma/client';
import type { DbClient } from '../../common/db/prisma';

export const roleInclude = {
  rolePermissions: { select: { permission: { select: { key: true } } } },
} satisfies Prisma.RoleInclude;

export type RoleRecord = Prisma.RoleGetPayload<{ include: typeof roleInclude }>;

export function findMany(
  db: DbClient,
  args: {
    where: Prisma.RoleWhereInput;
    orderBy: Prisma.RoleOrderByWithRelationInput[];
    skip: number;
    take: number;
  },
): Promise<RoleRecord[]> {
  return db.role.findMany({ ...args, include: roleInclude });
}

export function count(db: DbClient, where: Prisma.RoleWhereInput): Promise<number> {
  return db.role.count({ where });
}

export function findInOrganization(
  db: DbClient,
  organizationId: string,
  roleId: string,
): Promise<RoleRecord | null> {
  return db.role.findFirst({ where: { id: roleId, organizationId }, include: roleInclude });
}

/** Number of DISTINCT users holding each role (a user may hold one role for several sites). */
export async function userCounts(db: DbClient, roleIds: string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (roleIds.length === 0) return counts;
  const pairs = await db.userRole.findMany({
    where: { roleId: { in: roleIds } },
    distinct: ['roleId', 'userId'],
    select: { roleId: true, userId: true },
  });
  for (const pair of pairs) counts.set(pair.roleId, (counts.get(pair.roleId) ?? 0) + 1);
  return counts;
}

/** Ids of the users holding the role (to refresh their realtime rooms after a change). */
export async function userIdsWithRole(db: DbClient, roleId: string): Promise<string[]> {
  const pairs = await db.userRole.findMany({
    where: { roleId },
    distinct: ['userId'],
    select: { userId: true },
  });
  return pairs.map((pair) => pair.userId);
}

export async function replacePermissions(
  db: DbClient,
  roleId: string,
  permissionKeys: string[],
): Promise<void> {
  const permissions = await db.permission.findMany({
    where: { key: { in: permissionKeys } },
    select: { id: true },
  });
  const ids = permissions.map((permission) => permission.id);
  await db.rolePermission.deleteMany({ where: { roleId, permissionId: { notIn: ids } } });
  await db.rolePermission.createMany({
    data: ids.map((permissionId) => ({ roleId, permissionId })),
    skipDuplicates: true,
  });
}
