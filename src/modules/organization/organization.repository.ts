import type { Prisma } from '@prisma/client';
import type { DbClient } from '../../common/db/prisma';

export function findById(db: DbClient, organizationId: string) {
  return db.organization.findUnique({ where: { id: organizationId } });
}

export function update(db: DbClient, organizationId: string, data: Prisma.OrganizationUpdateInput) {
  return db.organization.update({ where: { id: organizationId }, data });
}
