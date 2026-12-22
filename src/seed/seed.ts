/**
 * Database seed logic (`npm run db:seed` / `prisma db seed`; in the production image:
 * `node dist/seed/run.js`). Idempotent — safe to run repeatedly.
 *
 * Development / test:
 *   permission catalog, organization "Demo Security Co" (Asia/Kolkata), sites "Head Office" and
 *   "Warehouse", the six system roles and the six development logins of the API contract
 *   (password `ChangeMe!12345`). Re-running restores those logins to their documented state.
 *
 * Production:
 *   refuses to run unless ALLOW_PRODUCTION_SEED=bootstrap, and then creates ONLY the permission
 *   catalog, the system roles and one super admin (BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD,
 *   mustChangePassword=true). Demo data and the well-known password never reach production.
 */
import { type PrismaClient, type Organization, type Role } from '@prisma/client';
import { ensureSystemRoles, syncPermissionCatalog } from '../common/auth/catalog';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, hashPassword } from '../common/auth/password';
import type { SystemRoleKey } from '../common/auth/permissions';
import { DEFAULT_ORGANIZATION_SETTINGS } from '../common/organization/settings';
import { seedDemoCameras } from './cameras.seed';

export const DEMO_ORGANIZATION_NAME = 'Demo Security Co';
export const DEMO_PASSWORD = 'ChangeMe!12345';

type DemoUser = {
  email: string;
  fullName: string;
  role: SystemRoleKey;
  /** Site the grant is limited to (null = organization-wide). */
  site: string | null;
  employee: { code: string; firstName: string; lastName: string; jobTitle: string; site: string } | null;
};

export const DEMO_USERS: readonly DemoUser[] = [
  {
    email: 'superadmin@demo.local',
    fullName: 'Demo Super Admin',
    role: 'SUPER_ADMIN',
    site: null,
    employee: null,
  },
  { email: 'admin@demo.local', fullName: 'Demo Admin', role: 'ADMIN', site: null, employee: null },
  {
    email: 'manager@demo.local',
    fullName: 'Demo Manager',
    role: 'MANAGER',
    site: null,
    employee: {
      code: 'EMP-0001',
      firstName: 'Demo',
      lastName: 'Manager',
      jobTitle: 'Operations Manager',
      site: 'Head Office',
    },
  },
  {
    email: 'operator@demo.local',
    fullName: 'Demo Operator',
    role: 'SECURITY_OPERATOR',
    site: 'Head Office',
    employee: {
      code: 'EMP-0003',
      firstName: 'Demo',
      lastName: 'Operator',
      jobTitle: 'Security Operator',
      site: 'Head Office',
    },
  },
  {
    email: 'employee@demo.local',
    fullName: 'Demo Employee',
    role: 'EMPLOYEE',
    site: null,
    employee: {
      code: 'EMP-0002',
      firstName: 'Demo',
      lastName: 'Employee',
      jobTitle: 'Security Guard',
      site: 'Head Office',
    },
  },
  { email: 'auditor@demo.local', fullName: 'Demo Auditor', role: 'AUDITOR', site: null, employee: null },
];

type Log = (message: string) => void;

async function ensureGrant(
  prisma: PrismaClient,
  userId: string,
  roleId: string,
  siteId: string | null,
): Promise<void> {
  const existing = await prisma.userRole.findFirst({ where: { userId, roleId, siteId } });
  if (!existing) await prisma.userRole.create({ data: { userId, roleId, siteId } });
}

/** Demo data for local development and manual testing. */
export async function seedDevelopment(
  prisma: PrismaClient,
  log: Log = () => undefined,
): Promise<Organization> {
  await syncPermissionCatalog(prisma);

  const organization =
    (await prisma.organization.findFirst({
      where: { name: DEMO_ORGANIZATION_NAME },
      orderBy: { createdAt: 'asc' },
    })) ??
    (await prisma.organization.create({
      data: {
        name: DEMO_ORGANIZATION_NAME,
        timezone: 'Asia/Kolkata',
        settings: { ...DEFAULT_ORGANIZATION_SETTINGS },
      },
    }));
  log(`organization: ${organization.name} (${organization.id})`);

  const siteIdByName = new Map<string, string>();
  for (const site of [
    { name: 'Head Office', address: '1 Demo Plaza, Mumbai' },
    { name: 'Warehouse', address: '42 Logistics Park, Pune' },
  ]) {
    const row = await prisma.site.upsert({
      where: { organizationId_name: { organizationId: organization.id, name: site.name } },
      create: { organizationId: organization.id, name: site.name, address: site.address },
      update: {},
    });
    siteIdByName.set(site.name, row.id);
  }

  const roles: Record<SystemRoleKey, Role> = await ensureSystemRoles(prisma, organization.id);
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const employeeIdByCode = new Map<string, string>();

  for (const demo of DEMO_USERS) {
    const documentedState = {
      fullName: demo.fullName,
      passwordHash,
      status: 'ACTIVE' as const,
      mustChangePassword: false,
      failedLoginCount: 0,
      lockedUntil: null,
    };
    const existing = await prisma.user.findUnique({ where: { email: demo.email } });
    if (existing && existing.organizationId !== organization.id) {
      throw new Error(`${demo.email} already exists in another organization; refusing to touch it`);
    }
    const user = existing
      ? await prisma.user.update({ where: { id: existing.id }, data: documentedState })
      : await prisma.user.create({
          data: { organizationId: organization.id, email: demo.email, ...documentedState },
        });

    await ensureGrant(
      prisma,
      user.id,
      roles[demo.role].id,
      demo.site ? (siteIdByName.get(demo.site) ?? null) : null,
    );

    if (demo.employee) {
      const profile = {
        firstName: demo.employee.firstName,
        lastName: demo.employee.lastName,
        email: demo.email,
        jobTitle: demo.employee.jobTitle,
        siteId: siteIdByName.get(demo.employee.site) ?? null,
        userId: user.id,
      };
      const employee = await prisma.employee.upsert({
        where: {
          organizationId_employeeCode: { organizationId: organization.id, employeeCode: demo.employee.code },
        },
        create: {
          organizationId: organization.id,
          employeeCode: demo.employee.code,
          status: 'ACTIVE',
          ...profile,
        },
        update: { userId: user.id },
      });
      employeeIdByCode.set(demo.employee.code, employee.id);
    }
    log(`user: ${demo.email} → ${demo.role}${demo.site ? ` @ ${demo.site}` : ''}`);
  }

  // The demo employee and operator report to the demo manager (gives the TEAM scope something to show).
  const managerEmployeeId = employeeIdByCode.get('EMP-0001');
  if (managerEmployeeId) {
    await prisma.employee.updateMany({
      where: {
        organizationId: organization.id,
        employeeCode: { in: ['EMP-0002', 'EMP-0003'] },
        managerId: null,
      },
      data: { managerId: managerEmployeeId },
    });
  }
  await seedDemoCameras(prisma, organization, log);
  return organization;
}

/** Minimal production bootstrap: catalog, system roles, one super admin. Nothing else. */
export async function seedBootstrap(
  prisma: PrismaClient,
  env: NodeJS.ProcessEnv,
  log: Log = () => undefined,
): Promise<void> {
  const email = env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
  const password = env.BOOTSTRAP_ADMIN_PASSWORD;
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new Error('BOOTSTRAP_ADMIN_EMAIL must be set to a valid e-mail address');
  }
  if (!password || password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
    throw new Error(
      `BOOTSTRAP_ADMIN_PASSWORD must be ${PASSWORD_MIN_LENGTH}–${PASSWORD_MAX_LENGTH} characters`,
    );
  }
  if (password === DEMO_PASSWORD) {
    throw new Error('BOOTSTRAP_ADMIN_PASSWORD must not be the documented development password');
  }

  await syncPermissionCatalog(prisma);

  const existingUser = await prisma.user.findUnique({ where: { email } });
  const organization =
    (existingUser
      ? await prisma.organization.findUnique({ where: { id: existingUser.organizationId } })
      : await prisma.organization.findFirst({ orderBy: { createdAt: 'asc' } })) ??
    (await prisma.organization.create({
      data: {
        name: env.BOOTSTRAP_ORGANIZATION_NAME?.trim() || 'Organization',
        timezone: env.BOOTSTRAP_ORGANIZATION_TIMEZONE?.trim() || 'UTC',
        // A production organization starts with the second factor mandatory for privileged
        // roles: the bootstrap super admin must enrol (after changing the password) before
        // anything outside /auth opens. A super admin can relax it in the settings later.
        settings: { ...DEFAULT_ORGANIZATION_SETTINGS, enforceMfaForPrivilegedRoles: true },
      },
    }));
  const roles = await ensureSystemRoles(prisma, organization.id);

  if (existingUser) {
    // Never reset the credentials of an existing account from the environment.
    log(`super admin ${email} already exists; left untouched`);
    await ensureGrant(prisma, existingUser.id, roles.SUPER_ADMIN.id, null);
    return;
  }
  const user = await prisma.user.create({
    data: {
      organizationId: organization.id,
      email,
      fullName: 'Administrator',
      passwordHash: await hashPassword(password),
      mustChangePassword: true,
    },
  });
  await ensureGrant(prisma, user.id, roles.SUPER_ADMIN.id, null);
  log(
    `created super admin ${email} in organization "${organization.name}" (must change password at first sign-in)`,
  );
}

export async function runSeed(
  prisma: PrismaClient,
  env: NodeJS.ProcessEnv = process.env,
  log: Log = () => undefined,
): Promise<void> {
  if (env.NODE_ENV === 'production') {
    if (env.ALLOW_PRODUCTION_SEED !== 'bootstrap') {
      throw new Error(
        'Refusing to seed a production database. Set ALLOW_PRODUCTION_SEED=bootstrap (with BOOTSTRAP_ADMIN_EMAIL and ' +
          'BOOTSTRAP_ADMIN_PASSWORD) to create only the permission catalog, system roles and one super admin.',
      );
    }
    await seedBootstrap(prisma, env, log);
    return;
  }
  const organization = await seedDevelopment(prisma, log);
  // Lazy import: the workforce seed runs the attendance engine, which loads the application
  // configuration — something the production bootstrap above must not depend on.
  const { seedWorkforce } = await import('./workforce.seed');
  await seedWorkforce(prisma, organization, log, env);
}
