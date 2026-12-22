import { describe, expect, it } from 'vitest';
import { DEMO_PASSWORD, DEMO_USERS, runSeed } from '../../prisma/seed';
import { PERMISSION_CATALOG, SYSTEM_ROLES } from '../../src/common/auth/permissions';
import { verifyPassword } from '../../src/common/auth/password';
import { ApiClient, type ErrorBody } from '../helpers/api';
import { prisma } from '../helpers/db';

// The identity part of the seed is under test here; the attendance history (which takes a few
// seconds to generate) is covered by seed.workforce.test.ts.
const DEV_ENV = { NODE_ENV: 'development', SEED_ATTENDANCE_DAYS: '0' } as NodeJS.ProcessEnv;

async function snapshot() {
  const [organizations, sites, roles, permissions, rolePermissions, users, userRoles, employees] =
    await Promise.all([
      prisma.organization.count(),
      prisma.site.count(),
      prisma.role.count(),
      prisma.permission.count(),
      prisma.rolePermission.count(),
      prisma.user.count(),
      prisma.userRole.count(),
      prisma.employee.count(),
    ]);
  return { organizations, sites, roles, permissions, rolePermissions, users, userRoles, employees };
}

describe('prisma/seed.ts — development', () => {
  it('creates the demo organization, sites, catalog, system roles and the six logins', async () => {
    await runSeed(prisma, DEV_ENV);

    const organization = await prisma.organization.findFirstOrThrow();
    expect(organization).toMatchObject({
      name: 'Demo Security Co',
      timezone: 'Asia/Kolkata',
      status: 'ACTIVE',
    });
    expect((await prisma.site.findMany({ orderBy: { name: 'asc' } })).map((site) => site.name)).toEqual([
      'Head Office',
      'Warehouse',
    ]);

    expect((await prisma.permission.findMany()).map((p) => p.key).sort()).toEqual(
      PERMISSION_CATALOG.map((p) => p.key).sort(),
    );
    const roles = await prisma.role.findMany({
      include: { rolePermissions: { include: { permission: true } } },
    });
    expect(roles).toHaveLength(6);
    for (const definition of SYSTEM_ROLES) {
      const role = roles.find((candidate) => candidate.key === definition.key)!;
      expect(role).toMatchObject({
        isSystem: true,
        isPrivileged: definition.isPrivileged,
        dataScope: definition.dataScope,
      });
      expect(role.rolePermissions.map((rp) => rp.permission.key).sort()).toEqual(
        [...definition.permissions].sort(),
      );
    }

    const users = await prisma.user.findMany({
      include: { userRoles: { include: { role: true, site: true } }, employee: true },
      orderBy: { email: 'asc' },
    });
    expect(users.map((user) => user.email)).toEqual([
      'admin@demo.local',
      'auditor@demo.local',
      'employee@demo.local',
      'manager@demo.local',
      'operator@demo.local',
      'superadmin@demo.local',
    ]);
    for (const user of users) {
      expect(user).toMatchObject({ status: 'ACTIVE', mustChangePassword: false, mfaEnabled: false });
      expect(user.passwordHash).toMatch(/^\$argon2id\$/);
      expect(user.userRoles).toHaveLength(1);
    }
    expect(await verifyPassword(users[0]!.passwordHash, DEMO_PASSWORD)).toBe(true);

    const byEmail = new Map(users.map((user) => [user.email, user]));
    const grant = (email: string) => byEmail.get(email)!.userRoles[0]!;
    expect(grant('superadmin@demo.local')).toMatchObject({ role: { key: 'SUPER_ADMIN' }, siteId: null });
    expect(grant('admin@demo.local')).toMatchObject({ role: { key: 'ADMIN' }, siteId: null });
    expect(grant('manager@demo.local')).toMatchObject({ role: { key: 'MANAGER' }, siteId: null });
    expect(grant('employee@demo.local')).toMatchObject({ role: { key: 'EMPLOYEE' }, siteId: null });
    expect(grant('auditor@demo.local')).toMatchObject({ role: { key: 'AUDITOR' }, siteId: null });
    // The operator is granted SECURITY_OPERATOR on "Head Office" ONLY.
    expect(grant('operator@demo.local')).toMatchObject({
      role: { key: 'SECURITY_OPERATOR' },
      site: { name: 'Head Office' },
    });

    // Employee records are linked for manager / employee / operator, and only for them.
    expect(
      [...byEmail.values()]
        .filter((user) => user.employee)
        .map((user) => user.email)
        .sort(),
    ).toEqual(['employee@demo.local', 'manager@demo.local', 'operator@demo.local']);
    const manager = byEmail.get('manager@demo.local')!.employee!;
    expect(byEmail.get('employee@demo.local')!.employee!.managerId).toBe(manager.id);
    expect(DEMO_USERS).toHaveLength(6);
  });

  it('is idempotent and restores the documented login state', async () => {
    await runSeed(prisma, DEV_ENV);
    const first = await snapshot();

    // Someone locked and changed the demo super admin in the meantime.
    await prisma.user.update({
      where: { email: 'superadmin@demo.local' },
      data: {
        passwordHash: 'garbage',
        status: 'DISABLED',
        mustChangePassword: true,
        failedLoginCount: 4,
        lockedUntil: new Date(Date.now() + 60_000),
      },
    });

    await runSeed(prisma, DEV_ENV);
    await runSeed(prisma, DEV_ENV);
    expect(await snapshot()).toEqual(first);
    expect(first).toMatchObject({
      organizations: 1,
      sites: 2,
      roles: 6,
      permissions: 25,
      users: 6,
      userRoles: 6,
      employees: 14,
    });

    const restored = await prisma.user.findUniqueOrThrow({ where: { email: 'superadmin@demo.local' } });
    expect(restored).toMatchObject({
      status: 'ACTIVE',
      mustChangePassword: false,
      failedLoginCount: 0,
      lockedUntil: null,
    });
  });

  it('the seeded logins work through the API with the documented password', async () => {
    await runSeed(prisma, DEV_ENV);

    const superAdmin = new ApiClient();
    const login = await superAdmin.login('superadmin@demo.local', DEMO_PASSWORD);
    expect(login.status).toBe(200);
    const me = (await superAdmin.get('/api/v1/auth/me').expect(200)).body as {
      data: {
        organization: { name: string; timezone: string };
        permissions: string[];
        roles: Array<{ key: string }>;
      };
    };
    expect(me.data.organization).toMatchObject({ name: 'Demo Security Co', timezone: 'Asia/Kolkata' });
    expect(me.data.roles.map((role) => role.key)).toEqual(['SUPER_ADMIN']);
    expect(me.data.permissions).toHaveLength(25);
    await superAdmin.get('/api/v1/users').expect(200);

    // The operator only sees the site of the grant.
    const operator = new ApiClient();
    expect((await operator.login('operator@demo.local', DEMO_PASSWORD)).status).toBe(200);
    const sites = (await operator.get('/api/v1/sites').expect(200)).body as { data: Array<{ name: string }> };
    expect(sites.data.map((site) => site.name)).toEqual(['Head Office']);
    expect(((await operator.get('/api/v1/users').expect(403)).body as ErrorBody).error.code).toBe(
      'FORBIDDEN',
    );
  });
});

describe('prisma/seed.ts — production', () => {
  it('refuses to run in production without ALLOW_PRODUCTION_SEED=bootstrap', async () => {
    await expect(runSeed(prisma, { NODE_ENV: 'production' } as NodeJS.ProcessEnv)).rejects.toThrow(
      /Refusing to seed a production database/,
    );
    await expect(
      runSeed(prisma, { NODE_ENV: 'production', ALLOW_PRODUCTION_SEED: 'true' } as NodeJS.ProcessEnv),
    ).rejects.toThrow(/Refusing/);
    expect(await snapshot()).toMatchObject({ organizations: 0, users: 0, permissions: 0 });
  });

  it('bootstrap creates only the catalog, the system roles and one super admin who must change the password', async () => {
    const env = {
      NODE_ENV: 'production',
      ALLOW_PRODUCTION_SEED: 'bootstrap',
      BOOTSTRAP_ADMIN_EMAIL: 'Root@Example.com',
      BOOTSTRAP_ADMIN_PASSWORD: 'A-Real-Bootstrap-Secret-9',
      BOOTSTRAP_ORGANIZATION_NAME: 'Example Org',
    } as NodeJS.ProcessEnv;

    await runSeed(prisma, env);
    await runSeed(prisma, env); // idempotent
    expect(await snapshot()).toEqual({
      organizations: 1,
      sites: 0,
      roles: 6,
      permissions: 25,
      rolePermissions: await prisma.rolePermission.count(),
      users: 1,
      userRoles: 1,
      employees: 0,
    });

    const admin = await prisma.user.findUniqueOrThrow({
      where: { email: 'root@example.com' },
      include: { userRoles: { include: { role: true } }, organization: true },
    });
    expect(admin).toMatchObject({
      mustChangePassword: true,
      status: 'ACTIVE',
      organization: { name: 'Example Org' },
    });
    expect(admin.userRoles).toMatchObject([{ siteId: null, role: { key: 'SUPER_ADMIN' } }]);
    // A production organization starts with the second factor mandatory for privileged roles.
    expect(admin.organization.settings).toMatchObject({ enforceMfaForPrivilegedRoles: true });
    expect(await verifyPassword(admin.passwordHash, 'A-Real-Bootstrap-Secret-9')).toBe(true);
    expect(await prisma.user.count({ where: { email: { endsWith: '@demo.local' } } })).toBe(0);

    // A later run with another password never resets the existing account.
    await runSeed(prisma, { ...env, BOOTSTRAP_ADMIN_PASSWORD: 'Another-Secret-Value-1' });
    const unchanged = await prisma.user.findUniqueOrThrow({ where: { email: 'root@example.com' } });
    expect(unchanged.passwordHash).toBe(admin.passwordHash);
  });

  it('bootstrap validates its inputs and rejects the development password', async () => {
    const base = { NODE_ENV: 'production', ALLOW_PRODUCTION_SEED: 'bootstrap' } as NodeJS.ProcessEnv;
    await expect(runSeed(prisma, base)).rejects.toThrow(/BOOTSTRAP_ADMIN_EMAIL/);
    await expect(runSeed(prisma, { ...base, BOOTSTRAP_ADMIN_EMAIL: 'root@example.com' })).rejects.toThrow(
      /BOOTSTRAP_ADMIN_PASSWORD/,
    );
    await expect(
      runSeed(prisma, {
        ...base,
        BOOTSTRAP_ADMIN_EMAIL: 'root@example.com',
        BOOTSTRAP_ADMIN_PASSWORD: 'short',
      }),
    ).rejects.toThrow(/BOOTSTRAP_ADMIN_PASSWORD/);
    await expect(
      runSeed(prisma, {
        ...base,
        BOOTSTRAP_ADMIN_EMAIL: 'root@example.com',
        BOOTSTRAP_ADMIN_PASSWORD: DEMO_PASSWORD,
      }),
    ).rejects.toThrow(/development password/);
    expect(await prisma.user.count()).toBe(0);
  });
});
