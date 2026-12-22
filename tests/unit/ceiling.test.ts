import { describe, expect, it } from 'vitest';
import { beyondCeiling, exceedsCeiling } from '../../src/common/auth/ceiling';
import {
  DATA_SCOPED_PERMISSIONS,
  PERMISSION_KEYS,
  SYSTEM_ROLES,
  isPrivilegedRole,
  type PermissionKey,
} from '../../src/common/auth/permissions';
import type { Principal, PrincipalGrant } from '../../src/common/auth/principal';
import { employeeScopeWhere } from '../../src/common/auth/scope';

const grant = (overrides: Partial<PrincipalGrant> & { permissions: PermissionKey[] }): PrincipalGrant => ({
  roleId: 'role',
  roleKey: null,
  dataScope: 'ORGANIZATION',
  siteId: null,
  ...overrides,
});

const principal = (grants: PrincipalGrant[], extra: Partial<Principal> = {}): Principal => ({
  userId: 'user-1',
  organizationId: 'org-1',
  sessionId: 'session-1',
  employeeId: 'emp-self',
  grants,
  ...extra,
});

describe('privilege ceiling', () => {
  it('a permission must be held through a grant that is not limited to a site', () => {
    const caller = principal([
      grant({ permissions: ['users:manage', 'sites:read'] }),
      grant({ permissions: ['cameras:manage'], siteId: 'site-a' }),
    ]);
    expect(beyondCeiling(caller, [{ dataScope: 'ORGANIZATION', permissions: ['users:manage'] }])).toEqual([]);
    expect(
      beyondCeiling(caller, [{ dataScope: 'ORGANIZATION', permissions: ['cameras:manage', 'roles:manage'] }]),
    ).toEqual(['cameras:manage', 'roles:manage']);
    expect(exceedsCeiling(principal([]), [{ dataScope: 'SELF', permissions: ['attendance:self'] }])).toBe(
      true,
    );
    expect(exceedsCeiling(principal([]), [])).toBe(false);
  });

  it('a data-scoped permission must be held at a scope that is at least as wide', () => {
    const team = principal([grant({ permissions: ['attendance:read', 'sites:read'], dataScope: 'TEAM' })]);
    const access = (dataScope: PrincipalGrant['dataScope']) => [
      { dataScope, permissions: ['attendance:read', 'sites:read'] },
    ];
    expect(beyondCeiling(team, access('SELF'))).toEqual([]);
    expect(beyondCeiling(team, access('TEAM'))).toEqual([]);
    // `sites:read` does not depend on the data scope, `attendance:read` does.
    expect(beyondCeiling(team, access('ORGANIZATION'))).toEqual(['attendance:read (ORGANIZATION)']);

    const self = principal([grant({ permissions: ['attendance:read'], dataScope: 'SELF' })]);
    expect(beyondCeiling(self, access('TEAM'))).toEqual(['attendance:read (TEAM)', 'sites:read']);
  });

  it('takes the widest scope across the organization-wide grants, per permission', () => {
    const caller = principal([
      grant({ permissions: ['attendance:read', 'reports:view'], dataScope: 'TEAM' }),
      grant({ permissions: ['attendance:read'], dataScope: 'ORGANIZATION' }),
      // A site-limited ORGANIZATION grant does not lift the ceiling.
      grant({ permissions: ['reports:view'], dataScope: 'ORGANIZATION', siteId: 'site-a' }),
    ]);
    expect(
      beyondCeiling(caller, [
        { dataScope: 'ORGANIZATION', permissions: ['attendance:read', 'reports:view'] },
      ]),
    ).toEqual(['reports:view (ORGANIZATION)']);
  });

  it('every system role is within the reach of a super admin and nothing but itself exceeds ADMIN', () => {
    const byKey = new Map(SYSTEM_ROLES.map((role) => [role.key, role]));
    const holder = (key: string) => {
      const role = byKey.get(key as never)!;
      return principal([grant({ permissions: [...role.permissions], dataScope: role.dataScope })]);
    };
    for (const role of SYSTEM_ROLES) {
      expect(beyondCeiling(holder('SUPER_ADMIN'), [role]), role.key).toEqual([]);
    }
    expect(beyondCeiling(holder('ADMIN'), [byKey.get('SUPER_ADMIN')!])).toEqual([
      'roles:manage',
      'settings:manage',
    ]);
    for (const key of ['ADMIN', 'MANAGER', 'SECURITY_OPERATOR', 'EMPLOYEE'] as const) {
      expect(beyondCeiling(holder('ADMIN'), [byKey.get(key)!]), key).toEqual([]);
    }
    // A TEAM-scoped manager could not hand out the organization-wide reads of an auditor.
    expect(beyondCeiling(holder('MANAGER'), [byKey.get('AUDITOR')!])).toContain(
      'attendance:read (ORGANIZATION)',
    );
  });

  it('the data-scoped permissions are catalog permissions', () => {
    for (const key of DATA_SCOPED_PERMISSIONS) expect(PERMISSION_KEYS).toContain(key);
  });
});

describe('privileged roles', () => {
  it('a role is privileged by its flag or by any *:manage permission', () => {
    expect(isPrivilegedRole({ isPrivileged: true, permissions: [] })).toBe(true);
    expect(isPrivilegedRole({ isPrivileged: false, permissions: ['users:read', 'cameras:manage'] })).toBe(
      true,
    );
    expect(isPrivilegedRole({ isPrivileged: false, permissions: ['users:read', 'audit:read'] })).toBe(false);
    expect(isPrivilegedRole({ isPrivileged: false, permissions: [] })).toBe(false);
  });

  it('agrees with the flags of the system roles', () => {
    for (const role of SYSTEM_ROLES) {
      expect(isPrivilegedRole({ isPrivileged: false, permissions: role.permissions }), role.key).toBe(
        role.isPrivileged,
      );
    }
  });
});

describe('TEAM scope of a terminated employee record', () => {
  const teamGrant = grant({ permissions: ['attendance:read'], dataScope: 'TEAM' });

  it('is the team while the record is active or inactive', () => {
    for (const employeeStatus of ['ACTIVE', 'INACTIVE', undefined] as const) {
      const where = employeeScopeWhere(principal([teamGrant], { employeeStatus }), 'attendance:read');
      expect(where).toEqual({
        organizationId: 'org-1',
        OR: [
          {
            OR: [
              { id: 'emp-self' },
              { managerId: 'emp-self' },
              { department: { is: { managerEmployeeId: 'emp-self' } } },
            ],
          },
        ],
      });
    }
  });

  it('is only the own record once it is terminated; an ORGANIZATION grant is unaffected', () => {
    const terminated = principal([teamGrant], { employeeStatus: 'TERMINATED' });
    expect(employeeScopeWhere(terminated, 'attendance:read')).toEqual({
      organizationId: 'org-1',
      OR: [{ id: 'emp-self' }],
    });
    const atSite = principal([{ ...teamGrant, siteId: 'site-a' }], { employeeStatus: 'TERMINATED' });
    expect(employeeScopeWhere(atSite, 'attendance:read')).toEqual({
      organizationId: 'org-1',
      OR: [{ AND: [{ id: 'emp-self' }, { siteId: 'site-a' }] }],
    });
    const orgWide = principal([grant({ permissions: ['attendance:read'] })], {
      employeeStatus: 'TERMINATED',
    });
    expect(employeeScopeWhere(orgWide, 'attendance:read')).toEqual({ organizationId: 'org-1' });
  });
});
