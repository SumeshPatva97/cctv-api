import type { Employee, Prisma } from '@prisma/client';
import type { DbClient } from '../db/prisma';
import { ForbiddenError, NotFoundError } from '../errors';
import type { PermissionKey } from './permissions';
import { grantsWith, type Principal } from './principal';

/**
 * Data-scope resolvers (docs/API-CONTRACT.md §3).
 *
 * Workforce records (employees, attendance, corrections, reports): for a permission P the
 * caller's scope is the UNION over all grants whose role contains P:
 *   - ORGANIZATION + no site → every employee of the organization
 *   - ORGANIZATION + site    → employees whose siteId equals the grant's site
 *   - TEAM                   → own employee record, direct reports, and members of departments
 *                              the caller manages (intersected with the site if the grant has one);
 *                              only the own record once the caller's employee record is TERMINATED
 *   - SELF                   → own employee record
 *
 * Every returned filter is pinned to `principal.organizationId`, so composing it with other
 * filters (`{ AND: [scope, filters] }`) can never cross a tenant boundary.
 */

/**
 * Prisma filter selecting the employees the principal may access with `permission`.
 * Returns `null` when the principal has no access at all (no grant contains the permission,
 * or only TEAM/SELF grants without a linked employee record).
 *
 * To scope a related model, nest it: `{ organizationId, employee: employeeScopeWhere(...) }`.
 */
export function employeeScopeWhere(
  principal: Principal,
  permission: PermissionKey,
): Prisma.EmployeeWhereInput | null {
  const organizationId = principal.organizationId;
  const clauses: Prisma.EmployeeWhereInput[] = [];

  for (const grant of grantsWith(principal, permission)) {
    switch (grant.dataScope) {
      case 'ORGANIZATION': {
        if (grant.siteId === null) return { organizationId };
        clauses.push({ siteId: grant.siteId });
        break;
      }
      case 'TEAM': {
        if (principal.employeeId === null) break;
        // Offboarding: the team belongs to the position, not to the login. Once the caller's own
        // employee record is terminated, what is left of a TEAM scope is that record itself.
        const team: Prisma.EmployeeWhereInput =
          principal.employeeStatus === 'TERMINATED'
            ? { id: principal.employeeId }
            : {
                OR: [
                  { id: principal.employeeId },
                  { managerId: principal.employeeId },
                  { department: { is: { managerEmployeeId: principal.employeeId } } },
                ],
              };
        clauses.push(grant.siteId === null ? team : { AND: [team, { siteId: grant.siteId }] });
        break;
      }
      case 'SELF': {
        if (principal.employeeId === null) break;
        clauses.push({ id: principal.employeeId });
        break;
      }
    }
  }

  if (clauses.length === 0) return null;
  return { organizationId, OR: clauses };
}

/** True when `employeeId` is inside the principal's scope for `permission`. */
export async function isEmployeeInScope(
  db: DbClient,
  principal: Principal,
  permission: PermissionKey,
  employeeId: string,
): Promise<boolean> {
  const scope = employeeScopeWhere(principal, permission);
  if (!scope) return false;
  const count = await db.employee.count({ where: { AND: [scope, { id: employeeId }] } });
  return count > 0;
}

/**
 * Loads the employee if it is inside the principal's scope for `permission`.
 * Throws `ForbiddenError` when the principal does not hold the permission at all, and
 * `NotFoundError` when the employee does not exist, belongs to another organization or is
 * outside the caller's scope (existence is never revealed).
 */
export async function assertEmployeeInScope(
  db: DbClient,
  principal: Principal,
  permission: PermissionKey,
  employeeId: string,
): Promise<Employee> {
  if (grantsWith(principal, permission).length === 0) throw new ForbiddenError();
  const scope = employeeScopeWhere(principal, permission);
  const employee = scope
    ? await db.employee.findFirst({ where: { AND: [scope, { id: employeeId }] } })
    : null;
  if (!employee) throw new NotFoundError('Employee not found');
  return employee;
}

/**
 * Prisma filter selecting the cameras visible to the principal for `permission`
 * (`cameras:read`, `cameras:view_live`, `cameras:manage`):
 *   - any organization-wide grant containing P → every camera of the organization
 *   - site grants containing P                 → cameras of those sites
 *   - P through any grant + an explicit `camera_assignments` row → that camera
 * Soft-deleted cameras are always excluded. Returns `null` when no grant contains P.
 */
export function cameraScopeWhere(
  principal: Principal,
  permission: PermissionKey,
): Prisma.CameraWhereInput | null {
  const grants = grantsWith(principal, permission);
  if (grants.length === 0) return null;

  const base = {
    organizationId: principal.organizationId,
    deletedAt: null,
  } satisfies Prisma.CameraWhereInput;
  if (grants.some((grant) => grant.siteId === null)) return base;

  const siteIds = [...new Set(grants.map((grant) => grant.siteId).filter((id): id is string => id !== null))];
  return {
    ...base,
    OR: [{ siteId: { in: siteIds } }, { assignments: { some: { userId: principal.userId } } }],
  };
}

/** True when `cameraId` is visible to the principal for `permission`. */
export async function isCameraInScope(
  db: DbClient,
  principal: Principal,
  permission: PermissionKey,
  cameraId: string,
): Promise<boolean> {
  const scope = cameraScopeWhere(principal, permission);
  if (!scope) return false;
  const count = await db.camera.count({ where: { AND: [scope, { id: cameraId }] } });
  return count > 0;
}
