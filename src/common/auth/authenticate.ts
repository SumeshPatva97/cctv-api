import type { Prisma } from '@prisma/client';
import { prisma, type DbClient } from '../db/prisma';
import { SessionRevokedError, UnauthenticatedError } from '../errors';
import { parseOrganizationSettings, type OrganizationSettings } from '../organization/settings';
import { isPrivilegedRole, type DataScope } from './permissions';
import type { Principal, PrincipalGrant } from './principal';
import { verifyAccessToken } from './tokens';

/**
 * Loads everything that authorizes a request — session, user, organization, employee link
 * and role grants — straight from the database. Nothing here is cached: disabling a user,
 * changing roles or revoking a session is effective on the very next request.
 */

const userAuthInclude = {
  organization: true,
  employee: {
    select: {
      id: true,
      employeeCode: true,
      firstName: true,
      lastName: true,
      departmentId: true,
      siteId: true,
      status: true,
    },
  },
  userRoles: {
    orderBy: { createdAt: 'asc' },
    include: {
      role: { include: { rolePermissions: { include: { permission: { select: { key: true } } } } } },
    },
  },
} satisfies Prisma.UserInclude;

export type UserWithAuthRelations = Prisma.UserGetPayload<{ include: typeof userAuthInclude }>;

export type AuthRole = {
  id: string;
  key: string | null;
  name: string;
  siteId: string | null;
  dataScope: DataScope;
  isPrivileged: boolean;
};

export type AuthContext = {
  principal: Principal;
  user: {
    id: string;
    email: string;
    fullName: string;
    mfaEnabled: boolean;
    mustChangePassword: boolean;
  };
  organization: { id: string; name: string; timezone: string; settings: OrganizationSettings };
  employee: UserWithAuthRelations['employee'];
  roles: AuthRole[];
  /** Union of permission keys across all grants. */
  permissions: string[];
  /** The organization enforces MFA for privileged roles and this user has not enrolled yet. */
  mfaEnrollmentRequired: boolean;
};

/** Builds the auth context for a loaded user and a session id. */
export function buildAuthContext(user: UserWithAuthRelations, sessionId: string): AuthContext {
  const grants: PrincipalGrant[] = user.userRoles.map((userRole) => ({
    roleId: userRole.roleId,
    roleKey: userRole.role.key,
    dataScope: userRole.role.dataScope,
    siteId: userRole.siteId,
    permissions: userRole.role.rolePermissions.map((rp) => rp.permission.key),
  }));
  const settings = parseOrganizationSettings(user.organization.settings);
  // Privileged by what the role can do, not only by the flag its author chose.
  const privilegedRoleIds = new Set(
    user.userRoles
      .filter((userRole) =>
        isPrivilegedRole({
          isPrivileged: userRole.role.isPrivileged,
          permissions: userRole.role.rolePermissions.map((rp) => rp.permission.key),
        }),
      )
      .map((userRole) => userRole.roleId),
  );
  const hasPrivilegedRole = privilegedRoleIds.size > 0;

  return {
    principal: {
      userId: user.id,
      organizationId: user.organizationId,
      sessionId,
      employeeId: user.employee?.id ?? null,
      employeeStatus: user.employee?.status ?? null,
      grants,
    },
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      mfaEnabled: user.mfaEnabled,
      mustChangePassword: user.mustChangePassword,
    },
    organization: {
      id: user.organization.id,
      name: user.organization.name,
      timezone: user.organization.timezone,
      settings,
    },
    employee: user.employee,
    roles: user.userRoles.map((userRole) => ({
      id: userRole.role.id,
      key: userRole.role.key,
      name: userRole.role.name,
      siteId: userRole.siteId,
      dataScope: userRole.role.dataScope,
      isPrivileged: privilegedRoleIds.has(userRole.roleId),
    })),
    permissions: [...new Set(grants.flatMap((grant) => grant.permissions))].sort(),
    mfaEnrollmentRequired: settings.enforceMfaForPrivilegedRoles && hasPrivilegedRole && !user.mfaEnabled,
  };
}

export async function loadUserForAuth(db: DbClient, userId: string): Promise<UserWithAuthRelations | null> {
  return db.user.findUnique({ where: { id: userId }, include: userAuthInclude });
}

/**
 * Resolves a session id to an auth context, enforcing that the session is live, the user is
 * active and the organization is not suspended.
 */
export async function authenticateSession(
  sessionId: string,
  expected?: { userId?: string; organizationId?: string },
): Promise<AuthContext> {
  const session = await prisma.session.findUnique({
    where: { id: sessionId },
    include: { user: { include: userAuthInclude } },
  });
  if (!session) throw new SessionRevokedError();
  if (expected?.userId !== undefined && session.userId !== expected.userId) throw new UnauthenticatedError();
  if (expected?.organizationId !== undefined && session.organizationId !== expected.organizationId) {
    throw new UnauthenticatedError();
  }
  if (session.revokedAt !== null) throw new SessionRevokedError();
  if (session.expiresAt.getTime() <= Date.now()) throw new UnauthenticatedError('Session expired');
  if (session.user.status !== 'ACTIVE') throw new SessionRevokedError('This account has been disabled');
  if (session.user.organization.status !== 'ACTIVE') {
    throw new SessionRevokedError('This organization is suspended');
  }
  return buildAuthContext(session.user, session.id);
}

/** Verifies an access JWT (from the `cctv_at` cookie) and resolves it to an auth context. */
export async function authenticateAccessToken(token: string | undefined): Promise<AuthContext> {
  if (!token) throw new UnauthenticatedError();
  const claims = verifyAccessToken(token);
  if (!claims) throw new UnauthenticatedError();
  return authenticateSession(claims.sessionId, {
    userId: claims.userId,
    organizationId: claims.organizationId,
  });
}
