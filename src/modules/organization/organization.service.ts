import type { Organization, Prisma } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import type { Principal } from '../../common/auth/principal';
import { prisma } from '../../common/db/prisma';
import { NotFoundError } from '../../common/errors';
import { parseOrganizationSettings } from '../../common/organization/settings';
import * as repository from './organization.repository';
import type { OrganizationDto, UpdateOrganizationBody } from './organization.schema';

export function toOrganizationDto(organization: Organization): OrganizationDto {
  return {
    id: organization.id,
    name: organization.name,
    timezone: organization.timezone,
    status: organization.status,
    settings: parseOrganizationSettings(organization.settings),
  };
}

/** The caller's own organization — the id always comes from the principal, never the client. */
export async function getOrganization(principal: Principal): Promise<OrganizationDto> {
  const organization = await repository.findById(prisma, principal.organizationId);
  if (!organization) throw new NotFoundError('Organization not found');
  return toOrganizationDto(organization);
}

export async function updateOrganization(
  principal: Principal,
  body: UpdateOrganizationBody,
): Promise<OrganizationDto> {
  return prisma.$transaction(async (tx) => {
    const current = await repository.findById(tx, principal.organizationId);
    if (!current) throw new NotFoundError('Organization not found');
    const before = toOrganizationDto(current);

    const data: Prisma.OrganizationUpdateInput = {};
    if (body.name !== undefined) data.name = body.name;
    if (body.timezone !== undefined) data.timezone = body.timezone;
    if (body.settings !== undefined) data.settings = { ...before.settings, ...body.settings };

    const after = toOrganizationDto(await repository.update(tx, current.id, data));
    await audit.record(tx, {
      action: 'organization.updated',
      entityType: 'organization',
      entityId: current.id,
      metadata: {
        before: { name: before.name, timezone: before.timezone, settings: before.settings },
        after: { name: after.name, timezone: after.timezone, settings: after.settings },
      },
    });
    return after;
  });
}
