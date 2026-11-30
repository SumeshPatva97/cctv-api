import type { Prisma, Site } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import type { PermissionKey } from '../../common/auth/permissions';
import { siteAccessFor, type Principal } from '../../common/auth/principal';
import { isUniqueViolation, prisma } from '../../common/db/prisma';
import { ConflictError, NotFoundError } from '../../common/errors';
import { paginated, toSkipTake, type PaginatedResponse } from '../../common/validation';
import * as repository from './sites.repository';
import type { CreateSiteBody, ListSitesQuery, SiteDto, UpdateSiteBody } from './sites.schema';

/**
 * Reading sites is allowed with `sites:read` and — for pickers — with `cameras:read`,
 * `employees:read` or `users:read`. A caller whose grants are all limited to sites only sees those sites.
 */
export const SITE_READ_PERMISSIONS: readonly PermissionKey[] = [
  'sites:read',
  'cameras:read',
  'employees:read',
  'users:read',
];

export function toSiteDto(site: Site): SiteDto {
  return {
    id: site.id,
    name: site.name,
    address: site.address,
    timezone: site.timezone,
    status: site.status,
    createdAt: site.createdAt.toISOString(),
    updatedAt: site.updatedAt.toISOString(),
  };
}

/** Tenant + visibility filter for reads. */
function readableWhere(principal: Principal): Prisma.SiteWhereInput {
  const access = siteAccessFor(principal, SITE_READ_PERMISSIONS);
  return {
    organizationId: principal.organizationId,
    ...(access === 'ALL' ? {} : { id: { in: access } }),
  };
}

const nameConflict = () =>
  new ConflictError('A site with this name already exists', [{ path: 'name', message: 'Must be unique' }]);

const auditView = (site: Site) => ({
  name: site.name,
  address: site.address,
  timezone: site.timezone,
  status: site.status,
});

export async function listSites(
  principal: Principal,
  query: ListSitesQuery,
): Promise<PaginatedResponse<SiteDto>> {
  const where: Prisma.SiteWhereInput = {
    AND: [
      readableWhere(principal),
      query.status ? { status: query.status } : {},
      query.q
        ? {
            OR: [
              { name: { contains: query.q, mode: 'insensitive' } },
              { address: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {},
    ],
  };
  const [sites, total] = await Promise.all([
    repository.findMany(prisma, {
      where,
      orderBy: [{ [query.sort.field]: query.sort.direction }, { id: 'asc' }],
      ...toSkipTake(query),
    }),
    repository.count(prisma, where),
  ]);
  return paginated(sites.map(toSiteDto), { page: query.page, pageSize: query.pageSize, total });
}

export async function getSite(principal: Principal, siteId: string): Promise<SiteDto> {
  const site = await repository.findFirst(prisma, { AND: [readableWhere(principal), { id: siteId }] });
  if (!site) throw new NotFoundError('Site not found');
  return toSiteDto(site);
}

export async function createSite(principal: Principal, body: CreateSiteBody): Promise<SiteDto> {
  try {
    return await prisma.$transaction(async (tx) => {
      const site = await repository.create(tx, {
        organizationId: principal.organizationId,
        name: body.name,
        address: body.address ?? null,
        timezone: body.timezone ?? null,
      });
      await audit.record(tx, {
        action: 'site.created',
        entityType: 'site',
        entityId: site.id,
        metadata: { after: auditView(site) },
      });
      return toSiteDto(site);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameConflict();
    throw error;
  }
}

export async function updateSite(
  principal: Principal,
  siteId: string,
  body: UpdateSiteBody,
): Promise<SiteDto> {
  try {
    return await prisma.$transaction(async (tx) => {
      const current = await repository.findFirst(tx, {
        id: siteId,
        organizationId: principal.organizationId,
      });
      if (!current) throw new NotFoundError('Site not found');

      const updated = await repository.update(tx, current.id, {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.address !== undefined ? { address: body.address } : {}),
        ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
      });

      let action = 'site.updated';
      if (updated.status !== current.status) {
        action = updated.status === 'ARCHIVED' ? 'site.archived' : 'site.restored';
      }
      await audit.record(tx, {
        action,
        entityType: 'site',
        entityId: current.id,
        metadata: { before: auditView(current), after: auditView(updated) },
      });
      return toSiteDto(updated);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameConflict();
    throw error;
  }
}
