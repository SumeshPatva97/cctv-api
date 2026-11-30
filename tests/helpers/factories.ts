import { randomBytes } from 'node:crypto';
import type {
  Camera,
  Department,
  Employee,
  EmployeeStatus,
  Organization,
  Prisma,
  Role,
  RoleDataScope,
  Site,
  User,
  UserStatus,
} from '@prisma/client';
import { buildAuthContext, loadUserForAuth } from '../../src/common/auth/authenticate';
import { ensureSystemRoles, syncPermissionCatalog } from '../../src/common/auth/catalog';
import { hashPassword } from '../../src/common/auth/password';
import type { PermissionKey, SystemRoleKey } from '../../src/common/auth/permissions';
import type { Principal } from '../../src/common/auth/principal';
import { prisma } from '../../src/common/db/prisma';
import {
  DEFAULT_ORGANIZATION_SETTINGS,
  type OrganizationSettings,
} from '../../src/common/organization/settings';

/**
 * Test factories. Everything is created directly in the database (no HTTP), with unique
 * names/e-mails so factories never collide. Other modules' tests are expected to reuse these.
 */

let sequence = 0;
const unique = (prefix: string) => `${prefix}-${(sequence += 1)}-${randomBytes(3).toString('hex')}`;

/** Password of every factory user. Hashed once per test file (Argon2 is deliberately slow). */
export const TEST_PASSWORD = 'Test-Password-123!';
let passwordHash: Promise<string> | null = null;
export function testPasswordHash(): Promise<string> {
  passwordHash ??= hashPassword(TEST_PASSWORD);
  return passwordHash;
}

export type TestOrganization = {
  organization: Organization;
  /** The six system roles, by key. */
  roles: Record<SystemRoleKey, Role>;
};

/** Organization with the permission catalog and all system roles in place. */
export async function createOrganization(
  overrides: {
    name?: string;
    timezone?: string;
    status?: 'ACTIVE' | 'SUSPENDED';
    settings?: Partial<OrganizationSettings>;
  } = {},
): Promise<TestOrganization> {
  await syncPermissionCatalog(prisma);
  const organization = await prisma.organization.create({
    data: {
      name: overrides.name ?? unique('Org'),
      timezone: overrides.timezone ?? 'Asia/Kolkata',
      status: overrides.status ?? 'ACTIVE',
      settings: { ...DEFAULT_ORGANIZATION_SETTINGS, ...overrides.settings },
    },
  });
  const roles = await ensureSystemRoles(prisma, organization.id);
  return { organization, roles };
}

export function createSite(
  organizationId: string,
  overrides: Partial<Pick<Site, 'name' | 'address' | 'timezone' | 'status'>> = {},
): Promise<Site> {
  return prisma.site.create({
    data: { organizationId, name: overrides.name ?? unique('Site'), ...overrides },
  });
}

/** Custom (non-system) role with an explicit permission set. */
export async function createRole(
  organizationId: string,
  options: { name?: string; dataScope?: RoleDataScope; permissions: PermissionKey[]; isPrivileged?: boolean },
): Promise<Role> {
  await syncPermissionCatalog(prisma);
  const permissions = await prisma.permission.findMany({ where: { key: { in: options.permissions } } });
  return prisma.role.create({
    data: {
      organizationId,
      name: options.name ?? unique('Role'),
      dataScope: options.dataScope ?? 'ORGANIZATION',
      isPrivileged: options.isPrivileged ?? false,
      rolePermissions: { create: permissions.map((permission) => ({ permissionId: permission.id })) },
    },
  });
}

export type GrantInput = { roleId: string; siteId?: string | null };

export async function createUser(
  organizationId: string,
  options: {
    email?: string;
    fullName?: string;
    status?: UserStatus;
    mustChangePassword?: boolean;
    /** Role grants; `siteId` omitted/null = organization-wide. */
    grants?: GrantInput[];
    /** Plain password (default TEST_PASSWORD — pre-hashed, fast). */
    password?: string;
  } = {},
): Promise<User> {
  return prisma.user.create({
    data: {
      organizationId,
      email: (options.email ?? `${unique('user')}@test.local`).toLowerCase(),
      fullName: options.fullName ?? unique('User'),
      status: options.status ?? 'ACTIVE',
      mustChangePassword: options.mustChangePassword ?? false,
      passwordHash: options.password ? await hashPassword(options.password) : await testPasswordHash(),
      userRoles: {
        create: (options.grants ?? []).map((grant) => ({
          roleId: grant.roleId,
          siteId: grant.siteId ?? null,
        })),
      },
    },
  });
}

/** Shortcut: a user holding one system role (optionally limited to a site). */
export function createUserWithRole(
  org: TestOrganization,
  roleKey: SystemRoleKey,
  options: Omit<NonNullable<Parameters<typeof createUser>[1]>, 'grants'> & { siteId?: string | null } = {},
): Promise<User> {
  const { siteId, ...rest } = options;
  return createUser(org.organization.id, {
    ...rest,
    grants: [{ roleId: org.roles[roleKey].id, siteId: siteId ?? null }],
  });
}

export function createEmployee(
  organizationId: string,
  overrides: {
    userId?: string | null;
    siteId?: string | null;
    managerId?: string | null;
    departmentId?: string | null;
    status?: EmployeeStatus;
    employeeCode?: string;
    firstName?: string;
    lastName?: string;
    email?: string | null;
  } = {},
): Promise<Employee> {
  return prisma.employee.create({
    data: {
      organizationId,
      employeeCode: overrides.employeeCode ?? unique('EMP'),
      firstName: overrides.firstName ?? 'Test',
      lastName: overrides.lastName ?? unique('Employee'),
      email: overrides.email ?? null,
      userId: overrides.userId ?? null,
      siteId: overrides.siteId ?? null,
      managerId: overrides.managerId ?? null,
      departmentId: overrides.departmentId ?? null,
      status: overrides.status ?? 'ACTIVE',
    },
  });
}

export function createDepartment(
  organizationId: string,
  overrides: { name?: string; siteId?: string | null; managerEmployeeId?: string | null } = {},
): Promise<Department> {
  return prisma.department.create({
    data: {
      organizationId,
      name: overrides.name ?? unique('Department'),
      siteId: overrides.siteId ?? null,
      managerEmployeeId: overrides.managerEmployeeId ?? null,
    },
  });
}

export function createCamera(
  organizationId: string,
  siteId: string,
  overrides: Partial<Prisma.CameraUncheckedCreateInput> = {},
): Promise<Camera> {
  return prisma.camera.create({
    data: {
      organizationId,
      siteId,
      name: unique('Camera'),
      host: '192.168.1.10',
      streamPath: `cam_${randomBytes(16).toString('hex')}`,
      ...overrides,
    },
  });
}

/**
 * The Principal the API would build for this user (same code path as `requireAuth`), for
 * exercising scope resolvers and services without HTTP.
 */
export async function principalFor(
  userId: string,
  sessionId = '00000000-0000-4000-8000-000000000000',
): Promise<Principal> {
  const user = await loadUserForAuth(prisma, userId);
  if (!user) throw new Error(`principalFor: user ${userId} not found`);
  return buildAuthContext(user, sessionId).principal;
}
