import { DATA_SCOPED_PERMISSIONS, DATA_SCOPE_RANK, type DataScope } from './permissions';
import type { Principal } from './principal';

/**
 * Privilege ceiling — what a caller may hand out, take away or take over.
 *
 * `users:manage` and `roles:manage` must not be paths to privilege escalation: an ADMIN (who
 * lacks `roles:manage` / `settings:manage`) could otherwise grant SUPER_ADMIN to anyone, and a
 * TEAM-scoped administrator could grant themselves the same permission with ORGANIZATION
 * scope. A caller is therefore limited to access that is contained in their own:
 *
 *   - the permission must be held through a grant that is not limited to a site, and
 *   - for a permission whose reach depends on the data scope, the caller's scope for that
 *     permission must be at least as wide (ORGANIZATION ⊃ TEAM ⊃ SELF).
 */

/** The access one role gives: its permission keys at its data scope. */
export type RoleAccess = { dataScope: DataScope; permissions: Iterable<string> };

/** Widest data scope per permission across the caller's organization-wide grants. */
function ceilingOf(principal: Principal): Map<string, number> {
  const ceiling = new Map<string, number>();
  for (const grant of principal.grants) {
    if (grant.siteId !== null) continue;
    const rank = DATA_SCOPE_RANK[grant.dataScope];
    for (const key of grant.permissions) ceiling.set(key, Math.max(ceiling.get(key) ?? -1, rank));
  }
  return ceiling;
}

/**
 * The parts of `roles` that are beyond the caller's ceiling, as readable items: `users:manage`
 * for a permission the caller does not hold organization-wide, `attendance:read (ORGANIZATION)`
 * for one held only at a narrower data scope. Empty when everything is within reach.
 */
export function beyondCeiling(principal: Principal, roles: Iterable<RoleAccess>): string[] {
  const ceiling = ceilingOf(principal);
  const beyond = new Set<string>();
  for (const role of roles) {
    for (const key of role.permissions) {
      const own = ceiling.get(key);
      if (own === undefined) beyond.add(key);
      else if (DATA_SCOPED_PERMISSIONS.has(key) && own < DATA_SCOPE_RANK[role.dataScope]) {
        beyond.add(`${key} (${role.dataScope})`);
      }
    }
  }
  return [...beyond].sort();
}

export function exceedsCeiling(principal: Principal, roles: Iterable<RoleAccess>): boolean {
  return beyondCeiling(principal, roles).length > 0;
}
