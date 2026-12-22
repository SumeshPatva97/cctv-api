import type { Prisma } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import { userAccessEvents } from '../../common/auth/access-events';
import { beyondCeiling, type RoleAccess } from '../../common/auth/ceiling';
import { PERMISSION_KEYS, isPrivilegedRole } from '../../common/auth/permissions';
import type { Principal } from '../../common/auth/principal';
import { isUniqueViolation, prisma } from '../../common/db/prisma';
import { ConflictError, ForbiddenError, NotFoundError } from '../../common/errors';
import { paginated, toSkipTake, type PaginatedResponse } from '../../common/validation';
import { realtime } from '../../realtime';
import * as repository from './roles.repository';
import type { RoleRecord } from './roles.repository';
import type { CreateRoleBody, ListRolesQuery, RoleDto, UpdateRoleBody } from './roles.schema';

const CATALOG_ORDER = new Map<string, number>(PERMISSION_KEYS.map((key, index) => [key, index]));

function permissionKeysOf(role: RoleRecord): string[] {
  return role.rolePermissions
    .map((rp) => rp.permission.key)
    .sort((a, b) => (CATALOG_ORDER.get(a) ?? 999) - (CATALOG_ORDER.get(b) ?? 999));
}

export function toRoleDto(role: RoleRecord, userCount: number): RoleDto {
  const permissions = permissionKeysOf(role);
  return {
    id: role.id,
    key: role.key,
    name: role.name,
    description: role.description,
    dataScope: role.dataScope,
    isSystem: role.isSystem,
    // What the API enforces: the flag, or any `*:manage` permission (see isPrivilegedRole).
    isPrivileged: isPrivilegedRole({ isPrivileged: role.isPrivileged, permissions }),
    permissions,
    userCount,
    createdAt: role.createdAt.toISOString(),
    updatedAt: role.updatedAt.toISOString(),
  };
}

const auditView = (role: RoleRecord) => ({
  name: role.name,
  description: role.description,
  dataScope: role.dataScope,
  isPrivileged: role.isPrivileged,
  permissions: permissionKeysOf(role),
});

const nameConflict = () =>
  new ConflictError('A role with this name already exists', [{ path: 'name', message: 'Must be unique' }]);

const accessOf = (role: RoleRecord): RoleAccess => ({
  dataScope: role.dataScope,
  permissions: permissionKeysOf(role),
});

/**
 * A role may only give access its author has: every permission held organization-wide and, where
 * the data scope matters, at a scope at least as wide (no escalation — common/auth/ceiling.ts).
 * This holds for the role as it is AND as it would become, so a role that is out of reach cannot
 * be renamed, re-scoped, re-flagged or deleted either.
 */
function assertWithinOwnAccess(principal: Principal, ...roles: RoleAccess[]): void {
  const beyond = beyondCeiling(principal, roles);
  if (beyond.length > 0) {
    throw new ForbiddenError(
      `You cannot create or change a role with access you do not hold yourself: ${beyond.join(', ')}`,
    );
  }
}

export async function listRoles(
  principal: Principal,
  query: ListRolesQuery,
): Promise<PaginatedResponse<RoleDto>> {
  const where: Prisma.RoleWhereInput = {
    organizationId: principal.organizationId,
    ...(query.q
      ? {
          OR: [
            { name: { contains: query.q, mode: 'insensitive' } },
            { description: { contains: query.q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const [roles, total] = await Promise.all([
    repository.findMany(prisma, {
      where,
      orderBy: [{ [query.sort.field]: query.sort.direction }, { id: 'asc' }],
      ...toSkipTake(query),
    }),
    repository.count(prisma, where),
  ]);
  const counts = await repository.userCounts(
    prisma,
    roles.map((role) => role.id),
  );
  return paginated(
    roles.map((role) => toRoleDto(role, counts.get(role.id) ?? 0)),
    { page: query.page, pageSize: query.pageSize, total },
  );
}

export async function getRole(principal: Principal, roleId: string): Promise<RoleDto> {
  const role = await repository.findInOrganization(prisma, principal.organizationId, roleId);
  if (!role) throw new NotFoundError('Role not found');
  const counts = await repository.userCounts(prisma, [role.id]);
  return toRoleDto(role, counts.get(role.id) ?? 0);
}

export async function createRole(principal: Principal, body: CreateRoleBody): Promise<RoleDto> {
  assertWithinOwnAccess(principal, { dataScope: body.dataScope, permissions: body.permissions });
  try {
    return await prisma.$transaction(async (tx) => {
      const created = await tx.role.create({
        data: {
          organizationId: principal.organizationId,
          key: null,
          name: body.name,
          description: body.description ?? null,
          dataScope: body.dataScope,
          isPrivileged: body.isPrivileged ?? false,
          isSystem: false,
        },
        select: { id: true },
      });
      await repository.replacePermissions(tx, created.id, body.permissions);
      const role = await repository.findInOrganization(tx, principal.organizationId, created.id);
      if (!role) throw new NotFoundError('Role not found');
      await audit.record(tx, {
        action: 'role.created',
        entityType: 'role',
        entityId: role.id,
        metadata: { after: auditView(role) },
      });
      return toRoleDto(role, 0);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameConflict();
    throw error;
  }
}

export async function updateRole(
  principal: Principal,
  roleId: string,
  body: UpdateRoleBody,
): Promise<RoleDto> {
  let affectedUserIds: string[] = [];
  let dto: RoleDto;
  try {
    dto = await prisma.$transaction(async (tx) => {
      const before = await repository.findInOrganization(tx, principal.organizationId, roleId);
      if (!before) throw new NotFoundError('Role not found');
      if (before.isSystem) throw new ConflictError('System roles cannot be modified');

      // Both what the role gives today and what it would give afterwards must be within reach —
      // whichever fields the request names.
      assertWithinOwnAccess(principal, accessOf(before), {
        dataScope: body.dataScope ?? before.dataScope,
        permissions: body.permissions ?? permissionKeysOf(before),
      });

      await tx.role.update({
        where: { id: before.id },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.dataScope !== undefined ? { dataScope: body.dataScope } : {}),
          ...(body.isPrivileged !== undefined ? { isPrivileged: body.isPrivileged } : {}),
        },
      });
      if (body.permissions !== undefined)
        await repository.replacePermissions(tx, before.id, body.permissions);

      const after = await repository.findInOrganization(tx, principal.organizationId, before.id);
      if (!after) throw new NotFoundError('Role not found');
      await audit.record(tx, {
        action: 'role.updated',
        entityType: 'role',
        entityId: after.id,
        metadata: { before: auditView(before), after: auditView(after) },
      });

      const accessChanged =
        before.dataScope !== after.dataScope ||
        permissionKeysOf(before).join(',') !== permissionKeysOf(after).join(',');
      if (accessChanged) affectedUserIds = await repository.userIdsWithRole(tx, after.id);

      const counts = await repository.userCounts(tx, [after.id]);
      return toRoleDto(after, counts.get(after.id) ?? 0);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameConflict();
    throw error;
  }

  // Permissions are re-read on every HTTP request, but realtime rooms are assigned at connect
  // time: drop the sockets of affected users so they reconnect into the right rooms.
  for (const userId of affectedUserIds) {
    await userAccessEvents.emit({ userId, reason: 'role_updated' });
    realtime.disconnectUser(userId);
  }
  return dto;
}

export async function deleteRole(principal: Principal, roleId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const role = await repository.findInOrganization(tx, principal.organizationId, roleId);
    if (!role) throw new NotFoundError('Role not found');
    if (role.isSystem) throw new ConflictError('System roles cannot be deleted');
    assertWithinOwnAccess(principal, accessOf(role));

    const assigned = await tx.userRole.count({ where: { roleId: role.id } });
    if (assigned > 0) {
      throw new ConflictError('This role is still assigned to users; remove the grants first');
    }
    await tx.role.delete({ where: { id: role.id } });
    await audit.record(tx, {
      action: 'role.deleted',
      entityType: 'role',
      entityId: role.id,
      metadata: { before: auditView(role) },
    });
  });
}
