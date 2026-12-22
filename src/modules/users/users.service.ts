import type { Prisma } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import { userAccessEvents } from '../../common/auth/access-events';
import { exceedsCeiling, type RoleAccess } from '../../common/auth/ceiling';
import { hashPassword } from '../../common/auth/password';
import { SUPER_ADMIN_ROLE_KEY } from '../../common/auth/permissions';
import type { Principal } from '../../common/auth/principal';
import { revokeUserSessions } from '../../common/auth/sessions';
import { isUniqueViolation, prisma, uniqueViolationFields, type DbClient } from '../../common/db/prisma';
import { ConflictError, ForbiddenError, NotFoundError, UnprocessableError } from '../../common/errors';
import { paginated, toSkipTake, type PaginatedResponse } from '../../common/validation';
import { realtime } from '../../realtime';
import * as repository from './users.repository';
import type { UserRecord } from './users.repository';
import type {
  CreateUserBody,
  ListUsersQuery,
  ResetPasswordBody,
  RoleGrantInput,
  UpdateUserBody,
  UserDto,
} from './users.schema';

export function toUserDto(user: UserRecord): UserDto {
  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    status: user.status,
    mfaEnabled: user.mfaEnabled,
    mustChangePassword: user.mustChangePassword,
    lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
    roles: user.userRoles.map((userRole) => ({
      id: userRole.role.id,
      key: userRole.role.key,
      name: userRole.role.name,
      siteId: userRole.siteId,
    })),
    employee: user.employee,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

// ───────────────────────── privilege ceiling ─────────────────────────
//
// `users:manage` must not be a path to privilege escalation: an ADMIN (who lacks
// `roles:manage` / `settings:manage`) could otherwise grant SUPER_ADMIN to anyone or reset a
// super admin's password. A caller may therefore only grant/revoke roles, and only manage
// users, whose access is contained in the caller's own — same permissions held
// organization-wide, at a data scope that is at least as wide (see common/auth/ceiling.ts).

const accessOf = (role: {
  dataScope: RoleAccess['dataScope'];
  rolePermissions: ReadonlyArray<{ permission: { key: string } }>;
}): RoleAccess => ({
  dataScope: role.dataScope,
  permissions: role.rolePermissions.map((rp) => rp.permission.key),
});

function assertCanManageUser(principal: Principal, target: UserRecord): void {
  if (target.id === principal.userId) return;
  if (
    exceedsCeiling(
      principal,
      target.userRoles.map((userRole) => accessOf(userRole.role)),
    )
  ) {
    throw new ForbiddenError('You cannot manage a user who has more privileges than you');
  }
}

// ───────────────────────── role grants ─────────────────────────

const grantKey = (grant: { roleId: string; siteId: string | null }) =>
  `${grant.roleId}:${grant.siteId ?? '*'}`;

type ResolvedRole = Awaited<ReturnType<typeof repository.findRoles>>[number];

/** Validates that every referenced role and site belongs to the caller's organization. */
async function resolveGrants(
  db: DbClient,
  organizationId: string,
  grants: RoleGrantInput[],
): Promise<Map<string, ResolvedRole>> {
  const roleIds = [...new Set(grants.map((grant) => grant.roleId))];
  const siteIds = [...new Set(grants.map((grant) => grant.siteId).filter((id): id is string => id !== null))];
  const [roles, sites] = await Promise.all([
    roleIds.length > 0 ? repository.findRoles(db, organizationId, roleIds) : [],
    siteIds.length > 0 ? repository.findSites(db, organizationId, siteIds) : [],
  ]);
  const roleById = new Map(roles.map((role) => [role.id, role]));
  const knownSites = new Set(sites.map((site) => site.id));

  const details = grants.flatMap((grant, index) => [
    ...(roleById.has(grant.roleId) ? [] : [{ path: `roles.${index}.roleId`, message: 'Role not found' }]),
    ...(grant.siteId === null || knownSites.has(grant.siteId)
      ? []
      : [{ path: `roles.${index}.siteId`, message: 'Site not found' }]),
  ]);
  if (details.length > 0) throw new UnprocessableError('One or more role grants are invalid', details);
  return roleById;
}

function assertCanAssign(principal: Principal, roles: Iterable<ResolvedRole>): void {
  for (const role of roles) {
    if (exceedsCeiling(principal, [accessOf(role)])) {
      throw new ForbiddenError(
        `You cannot grant or revoke the role "${role.name}" because it exceeds your own permissions`,
      );
    }
  }
}

const grantsView = (user: UserRecord) =>
  user.userRoles.map((userRole) => ({
    roleId: userRole.roleId,
    roleName: userRole.role.name,
    siteId: userRole.siteId,
  }));

const hasSuperAdminGrant = (user: UserRecord, organizationWideOnly: boolean): boolean =>
  user.userRoles.some(
    (userRole) =>
      userRole.role.key === SUPER_ADMIN_ROLE_KEY && (!organizationWideOnly || userRole.siteId === null),
  );

// ───────────────────────── employee link ─────────────────────────

/** Links (or unlinks, with null) the user's employee record. Returns true when something changed. */
async function setEmployeeLink(
  db: DbClient,
  organizationId: string,
  userId: string,
  employeeId: string | null,
): Promise<boolean> {
  const current = await db.employee.findFirst({ where: { organizationId, userId }, select: { id: true } });
  if (employeeId === null) {
    if (!current) return false;
    await db.employee.update({ where: { id: current.id }, data: { userId: null } });
    return true;
  }
  if (current?.id === employeeId) return false;

  const target = await db.employee.findFirst({
    where: { id: employeeId, organizationId },
    select: { id: true, userId: true },
  });
  if (!target) {
    throw new UnprocessableError('Employee not found', [
      { path: 'employeeId', message: 'Employee not found' },
    ]);
  }
  if (target.userId !== null && target.userId !== userId) {
    throw new ConflictError('This employee is already linked to another user', [
      { path: 'employeeId', message: 'Already linked to another user' },
    ]);
  }
  if (current) await db.employee.update({ where: { id: current.id }, data: { userId: null } });
  await db.employee.update({ where: { id: target.id }, data: { userId } });
  return true;
}

// ───────────────────────── queries ─────────────────────────

export async function listUsers(
  principal: Principal,
  query: ListUsersQuery,
): Promise<PaginatedResponse<UserDto>> {
  const where: Prisma.UserWhereInput = {
    organizationId: principal.organizationId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.roleId ? { userRoles: { some: { roleId: query.roleId } } } : {}),
    ...(query.q
      ? {
          OR: [
            { email: { contains: query.q, mode: 'insensitive' } },
            { fullName: { contains: query.q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const primary: Prisma.UserOrderByWithRelationInput =
    query.sort.field === 'lastLoginAt'
      ? { lastLoginAt: { sort: query.sort.direction, nulls: 'last' } }
      : { [query.sort.field]: query.sort.direction };

  const [users, total] = await Promise.all([
    repository.findMany(prisma, { where, orderBy: [primary, { id: 'asc' }], ...toSkipTake(query) }),
    repository.count(prisma, where),
  ]);
  return paginated(users.map(toUserDto), { page: query.page, pageSize: query.pageSize, total });
}

async function loadTarget(db: DbClient, principal: Principal, userId: string): Promise<UserRecord> {
  const user = await repository.findInOrganization(db, principal.organizationId, userId);
  if (!user) throw new NotFoundError('User not found');
  return user;
}

export async function getUser(principal: Principal, userId: string): Promise<UserDto> {
  return toUserDto(await loadTarget(prisma, principal, userId));
}

// ───────────────────────── mutations ─────────────────────────

export async function createUser(principal: Principal, body: CreateUserBody): Promise<UserDto> {
  const organizationId = principal.organizationId;
  const roleById = await resolveGrants(prisma, organizationId, body.roles);
  assertCanAssign(principal, roleById.values());
  const passwordHash = await hashPassword(body.password);

  try {
    return await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          organizationId,
          email: body.email,
          fullName: body.fullName,
          passwordHash,
          mustChangePassword: true,
          userRoles: { create: body.roles.map((grant) => ({ roleId: grant.roleId, siteId: grant.siteId })) },
        },
        select: { id: true },
      });
      if (body.employeeId) await setEmployeeLink(tx, organizationId, created.id, body.employeeId);

      const user = await loadTarget(tx, principal, created.id);
      await audit.record(tx, {
        action: 'user.created',
        entityType: 'user',
        entityId: user.id,
        metadata: {
          after: {
            email: user.email,
            fullName: user.fullName,
            status: user.status,
            roles: grantsView(user),
            employeeId: user.employee?.id ?? null,
          },
        },
      });
      return toUserDto(user);
    });
  } catch (error) {
    if (isUniqueViolation(error) && uniqueViolationFields(error).includes('email')) {
      throw new ConflictError('A user with this e-mail address already exists', [
        { path: 'email', message: 'Must be unique' },
      ]);
    }
    throw error;
  }
}

export async function updateUser(
  principal: Principal,
  userId: string,
  body: UpdateUserBody,
): Promise<UserDto> {
  const organizationId = principal.organizationId;
  const isSelf = userId === principal.userId;

  const result = await prisma.$transaction(async (tx) => {
    await repository.lockOrganization(tx, organizationId);
    const before = await loadTarget(tx, principal, userId);
    assertCanManageUser(principal, before);

    // Which employee a login acts as decides whose attendance `attendance:self` records and which
    // record the "not your own" rules protect. Nobody re-points their own login.
    if (isSelf && body.employeeId !== undefined && body.employeeId !== (before.employee?.id ?? null)) {
      throw new ForbiddenError(
        'You cannot change the employee record your own login is linked to; ask another administrator',
      );
    }

    const wasActiveSuperAdmin = before.status === 'ACTIVE' && hasSuperAdminGrant(before, true);
    const statusChanged = body.status !== undefined && body.status !== before.status;
    if (statusChanged && body.status === 'DISABLED' && isSelf) {
      throw new ConflictError('You cannot disable your own account');
    }

    let rolesChanged = false;
    if (body.roles !== undefined) {
      const currentKeys = new Set(before.userRoles.map(grantKey));
      const nextKeys = new Set(body.roles.map(grantKey));
      const added = body.roles.filter((grant) => !currentKeys.has(grantKey(grant)));
      const removed = before.userRoles.filter((userRole) => !nextKeys.has(grantKey(userRole)));
      rolesChanged = added.length > 0 || removed.length > 0;

      if (rolesChanged) {
        const roleById = await resolveGrants(tx, organizationId, body.roles);
        const touchedRoleIds = new Set([...added.map((g) => g.roleId), ...removed.map((g) => g.roleId)]);
        const removedRoles = await repository.findRoles(
          tx,
          organizationId,
          removed.map((g) => g.roleId),
        );
        assertCanAssign(principal, [
          ...[...roleById.values()].filter((role) => touchedRoleIds.has(role.id)),
          ...removedRoles,
        ]);

        const keepsSuperAdmin = body.roles.some(
          (grant) => roleById.get(grant.roleId)?.key === SUPER_ADMIN_ROLE_KEY,
        );
        if (isSelf && hasSuperAdminGrant(before, false) && !keepsSuperAdmin) {
          throw new ConflictError('You cannot remove your own last SUPER_ADMIN grant');
        }

        if (removed.length > 0) {
          await tx.userRole.deleteMany({ where: { id: { in: removed.map((userRole) => userRole.id) } } });
        }
        if (added.length > 0) {
          await tx.userRole.createMany({
            data: added.map((grant) => ({ userId, roleId: grant.roleId, siteId: grant.siteId })),
          });
        }
      }
    }

    const fullNameChanged = body.fullName !== undefined && body.fullName !== before.fullName;
    if (fullNameChanged || statusChanged) {
      await tx.user.update({
        where: { id: userId },
        data: {
          ...(fullNameChanged ? { fullName: body.fullName } : {}),
          ...(statusChanged ? { status: body.status } : {}),
        },
      });
    }

    const employeeChanged =
      body.employeeId !== undefined && (await setEmployeeLink(tx, organizationId, userId, body.employeeId));

    if (wasActiveSuperAdmin && (statusChanged || rolesChanged)) {
      if ((await repository.countActiveSuperAdmins(tx, organizationId)) === 0) {
        throw new ConflictError('The organization must keep at least one active super admin');
      }
    }

    // Disabling a user or changing role grants ends every session of that user immediately.
    const disabled = statusChanged && body.status === 'DISABLED';
    const revokedSessions =
      disabled || rolesChanged
        ? await revokeUserSessions(tx, userId, disabled ? 'user_disabled' : 'roles_changed')
        : [];

    const after = await loadTarget(tx, principal, userId);
    if (rolesChanged) {
      await audit.record(tx, {
        action: 'user.roles_changed',
        entityType: 'user',
        entityId: userId,
        metadata: {
          before: grantsView(before),
          after: grantsView(after),
          revokedSessions: revokedSessions.length,
        },
      });
    }
    if (statusChanged) {
      await audit.record(tx, {
        action: disabled ? 'user.disabled' : 'user.enabled',
        entityType: 'user',
        entityId: userId,
        metadata: {
          before: { status: before.status },
          after: { status: after.status },
          revokedSessions: revokedSessions.length,
        },
      });
    }
    if (fullNameChanged || employeeChanged) {
      await audit.record(tx, {
        action: 'user.updated',
        entityType: 'user',
        entityId: userId,
        metadata: {
          before: { fullName: before.fullName, employeeId: before.employee?.id ?? null },
          after: { fullName: after.fullName, employeeId: after.employee?.id ?? null },
        },
      });
    }
    return { user: after, sessionsRevoked: disabled || rolesChanged, disabled };
  });

  if (result.sessionsRevoked) {
    await userAccessEvents.emit({ userId, reason: result.disabled ? 'user_disabled' : 'roles_changed' });
    realtime.disconnectUser(userId);
  }
  return toUserDto(result.user);
}

export async function resetPassword(
  principal: Principal,
  userId: string,
  body: ResetPasswordBody,
): Promise<void> {
  if (userId === principal.userId) {
    throw new ConflictError('Use "change password" to change your own password');
  }
  const target = await loadTarget(prisma, principal, userId);
  assertCanManageUser(principal, target);
  const passwordHash = await hashPassword(body.newPassword);

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: target.id },
      data: { passwordHash, mustChangePassword: true, failedLoginCount: 0, lockedUntil: null },
    });
    const revoked = await revokeUserSessions(tx, target.id, 'password_reset');
    await audit.record(tx, {
      action: 'user.password_reset',
      entityType: 'user',
      entityId: target.id,
      metadata: { revokedSessions: revoked.length },
    });
  });
  await userAccessEvents.emit({ userId: target.id, reason: 'password_reset' });
  realtime.disconnectUser(target.id);
}

export async function resetMfa(principal: Principal, userId: string): Promise<void> {
  if (userId === principal.userId) {
    throw new ConflictError('Use the security settings to disable your own multi-factor authentication');
  }
  const target = await loadTarget(prisma, principal, userId);
  assertCanManageUser(principal, target);

  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where: { id: target.id }, data: { mfaEnabled: false, mfaSecretEncrypted: null } });
    await audit.record(tx, {
      action: 'user.mfa_reset',
      entityType: 'user',
      entityId: target.id,
      metadata: { wasEnabled: target.mfaEnabled },
    });
  });
}

export async function revokeSessions(principal: Principal, userId: string): Promise<void> {
  const target = await loadTarget(prisma, principal, userId);
  assertCanManageUser(principal, target);

  await prisma.$transaction(async (tx) => {
    const revoked = await revokeUserSessions(tx, target.id, 'revoked_by_admin');
    await audit.record(tx, {
      action: 'user.sessions_revoked',
      entityType: 'user',
      entityId: target.id,
      metadata: { revokedSessions: revoked.length },
    });
  });
  await userAccessEvents.emit({ userId: target.id, reason: 'sessions_revoked' });
  realtime.disconnectUser(target.id);
}
