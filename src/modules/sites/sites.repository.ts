import type { Prisma } from '@prisma/client';
import type { DbClient } from '../../common/db/prisma';

export function findMany(
  db: DbClient,
  args: {
    where: Prisma.SiteWhereInput;
    orderBy: Prisma.SiteOrderByWithRelationInput[];
    skip: number;
    take: number;
  },
) {
  return db.site.findMany(args);
}

export function count(db: DbClient, where: Prisma.SiteWhereInput) {
  return db.site.count({ where });
}

export function findFirst(db: DbClient, where: Prisma.SiteWhereInput) {
  return db.site.findFirst({ where });
}

export function create(db: DbClient, data: Prisma.SiteUncheckedCreateInput) {
  return db.site.create({ data });
}

export function update(db: DbClient, id: string, data: Prisma.SiteUncheckedUpdateInput) {
  return db.site.update({ where: { id }, data });
}
