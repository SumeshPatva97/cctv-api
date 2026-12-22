import type { DataScope, PermissionKey } from './permissions';

/** One role grant (`user_roles` row) of the caller, with the role's permission set. */
export type PrincipalGrant = {
  roleId: string;
  /** Stable key for system roles; null for custom roles. */
  roleKey: string | null;
  dataScope: DataScope;
  /** null = organization-wide grant; otherwise the grant is limited to this site. */
  siteId: string | null;
  permissions: readonly string[];
};

/**
 * The authenticated caller. Rebuilt from the database on every request (no caching), so role
 * changes, disabling a user and session revocation take effect immediately.
 */
export type Principal = {
  userId: string;
  organizationId: string;
  sessionId: string;
  /** Linked employee record, if any (required for `attendance:self` features). */
  employeeId: string | null;
  /**
   * Status of the linked employee record. A TERMINATED record still identifies the caller (the
   * "not your own attendance" rules keep applying) but no longer gives a TEAM scope: a manager
   * who has left does not keep access to the team through a login that was not disabled yet.
   */
  employeeStatus?: 'ACTIVE' | 'INACTIVE' | 'TERMINATED' | null;
  grants: readonly PrincipalGrant[];
};

export type PermissionCheckOptions = {
  /**
   * Require a grant that is not limited to a site. Use for non-workforce admin resources
   * (users, roles, sites, departments, shifts, audit, settings).
   */
  organizationWide?: boolean;
};

/** Grants of the principal whose role contains `permission`. */
export function grantsWith(principal: Principal, permission: PermissionKey | string): PrincipalGrant[] {
  return principal.grants.filter((grant) => grant.permissions.includes(permission));
}

/** True when the principal holds `permission` (any of them, when given an array). */
export function hasPermission(
  principal: Principal,
  permission: PermissionKey | readonly PermissionKey[],
  options: PermissionCheckOptions = {},
): boolean {
  const wanted = typeof permission === 'string' ? [permission] : permission;
  return principal.grants.some(
    (grant) =>
      (!options.organizationWide || grant.siteId === null) &&
      wanted.some((key) => grant.permissions.includes(key)),
  );
}

/** Union of permission keys across all grants (UI hint — the API always re-checks). */
export function permissionsOf(principal: Principal, options: PermissionCheckOptions = {}): string[] {
  const keys = new Set<string>();
  for (const grant of principal.grants) {
    if (options.organizationWide && grant.siteId !== null) continue;
    for (const key of grant.permissions) keys.add(key);
  }
  return [...keys].sort();
}

/**
 * Sites for which the principal holds `permission`: `'ALL'` when any matching grant is
 * organization-wide, otherwise the distinct site ids of the matching grants (possibly empty).
 */
export function siteAccessFor(
  principal: Principal,
  permission: PermissionKey | readonly PermissionKey[],
): 'ALL' | string[] {
  const wanted = typeof permission === 'string' ? [permission] : permission;
  const sites = new Set<string>();
  for (const grant of principal.grants) {
    if (!wanted.some((key) => grant.permissions.includes(key))) continue;
    if (grant.siteId === null) return 'ALL';
    sites.add(grant.siteId);
  }
  return [...sites];
}
