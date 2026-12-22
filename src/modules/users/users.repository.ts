import type { Prisma } from '@prisma/client';
import { SUPER_ADMIN_ROLE_KEY } from '../../common/auth/permissions';
import type { DbClient } from '../../common/db/prisma';

export const userInclude = {
  userRoles: {
    orderBy: { createdAt: 'asc' },
    include: {
      role: {
        select: {
          id: true,
          key: true,
          name: true,
          dataScope: true,
          rolePermissions: { select: { permission: { select: { key: true } } } },
        },
      },
    },
  },
  employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } },
} satisfies Prisma.UserInclude;

export type UserRecord = Prisma.UserGetPayload<{ include: typeof userInclude }>;

export function findMany(
  db: DbClient,
  args: {
    where: Prisma.UserWhereInput;
    orderBy: Prisma.UserOrderByWithRelationInput[];
    skip: number;
    take: number;
  },
): Promise<UserRecord[]> {
  return db.user.findMany({ ...args, include: userInclude });
}

export function count(db: DbClient, where: Prisma.UserWhereInput): Promise<number> {
  return db.user.count({ where });
}

/** Always tenant-scoped: a user of another organization is simply not found. */
export function findInOrganization(
  db: DbClient,
  organizationId: string,
  userId: string,
): Promise<UserRecord | null> {
  return db.user.findFirst({ where: { id: userId, organizationId }, include: userInclude });
}

export function findRoles(db: DbClient, organizationId: string, roleIds: string[]) {
  return db.role.findMany({
    where: { organizationId, id: { in: roleIds } },
    select: {
      id: true,
      key: true,
      name: true,
      dataScope: true,
      rolePermissions: { select: { permission: { select: { key: true } } } },
    },
  });
}

export function findSites(db: DbClient, organizationId: string, siteIds: string[]) {
  return db.site.findMany({ where: { organizationId, id: { in: siteIds } }, select: { id: true } });
}

/**
 * Serializes every change that can affect the "at least one active super admin" invariant
 * within an organization (row lock held until the surrounding transaction ends).
 */
export async function lockOrganization(db: DbClient, organizationId: string): Promise<void> {
  await db.$queryRaw`SELECT id FROM organizations WHERE id = ${organizationId}::uuid FOR UPDATE`;
}

/** Active users holding an organization-wide SUPER_ADMIN grant. */
export function countActiveSuperAdmins(db: DbClient, organizationId: string): Promise<number> {
  return db.user.count({
    where: {
      organizationId,
      status: 'ACTIVE',
      userRoles: { some: { siteId: null, role: { key: SUPER_ADMIN_ROLE_KEY, organizationId } } },
    },
  });
}
