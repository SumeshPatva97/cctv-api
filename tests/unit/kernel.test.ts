import { Writable } from 'node:stream';
import { Prisma } from '@prisma/client';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { sanitizeAuditMetadata } from '../../src/common/audit/audit';
import {
  PERMISSION_CATALOG,
  PERMISSION_KEYS,
  SYSTEM_ROLES,
  isPermissionKey,
  type PermissionKey,
} from '../../src/common/auth/permissions';
import {
  grantsWith,
  hasPermission,
  permissionsOf,
  siteAccessFor,
  type Principal,
  type PrincipalGrant,
} from '../../src/common/auth/principal';
import { cameraScopeWhere, employeeScopeWhere } from '../../src/common/auth/scope';
import {
  AccountLockedError,
  AppError,
  ConflictError,
  NotFoundError,
  RateLimitedError,
  ValidationError,
} from '../../src/common/errors';
import { REDACT_PATHS } from '../../src/common/logger';
import { toAppError } from '../../src/common/middleware/error-handler';
import {
  paginated,
  paginationQuerySchema,
  sortSchema,
  toOrderBy,
  toSkipTake,
  z,
} from '../../src/common/validation';
import { rooms, roomsForPrincipal } from '../../src/realtime/rooms';

const grant = (overrides: Partial<PrincipalGrant> & { permissions: PermissionKey[] }): PrincipalGrant => ({
  roleId: 'role',
  roleKey: null,
  dataScope: 'ORGANIZATION',
  siteId: null,
  ...overrides,
});

const principal = (grants: PrincipalGrant[], employeeId: string | null = 'emp-self'): Principal => ({
  userId: 'user-1',
  organizationId: 'org-1',
  sessionId: 'session-1',
  employeeId,
  grants,
});

describe('permission catalog and system roles (contract §3)', () => {
  it('contains exactly the 25 contract permissions, without duplicates', () => {
    expect(PERMISSION_KEYS).toHaveLength(25);
    expect(new Set(PERMISSION_KEYS).size).toBe(25);
    expect([...PERMISSION_KEYS].sort()).toEqual(
      [
        'dashboard:view',
        'employees:read',
        'employees:manage',
        'departments:read',
        'departments:manage',
        'shifts:read',
        'shifts:manage',
        'attendance:self',
        'attendance:read',
        'attendance:manage',
        'corrections:review',
        'reports:view',
        'reports:export',
        'cameras:read',
        'cameras:view_live',
        'cameras:manage',
        'sites:read',
        'sites:manage',
        'users:read',
        'users:manage',
        'roles:read',
        'roles:manage',
        'audit:read',
        'settings:read',
        'settings:manage',
      ].sort(),
    );
    expect(PERMISSION_CATALOG.every((permission) => permission.description.length > 0)).toBe(true);
    expect(isPermissionKey('cameras:view_live')).toBe(true);
    expect(isPermissionKey('cameras:delete')).toBe(false);
  });

  it('defines the six system roles exactly as the contract table', () => {
    const byKey = Object.fromEntries(SYSTEM_ROLES.map((role) => [role.key, role]));
    expect(Object.keys(byKey)).toEqual([
      'SUPER_ADMIN',
      'ADMIN',
      'MANAGER',
      'SECURITY_OPERATOR',
      'EMPLOYEE',
      'AUDITOR',
    ]);

    expect(byKey.SUPER_ADMIN).toMatchObject({ dataScope: 'ORGANIZATION', isPrivileged: true });
    expect([...byKey.SUPER_ADMIN!.permissions].sort()).toEqual([...PERMISSION_KEYS].sort());

    expect(byKey.ADMIN).toMatchObject({ dataScope: 'ORGANIZATION', isPrivileged: true });
    expect([...byKey.ADMIN!.permissions].sort()).toEqual(
      PERMISSION_KEYS.filter((key) => key !== 'roles:manage' && key !== 'settings:manage').sort(),
    );

    expect(byKey.MANAGER).toMatchObject({ dataScope: 'TEAM', isPrivileged: false });
    expect([...byKey.MANAGER!.permissions].sort()).toEqual(
      [
        'dashboard:view',
        'employees:read',
        'departments:read',
        'shifts:read',
        'attendance:self',
        'attendance:read',
        'corrections:review',
        'reports:view',
        'reports:export',
      ].sort(),
    );

    expect(byKey.SECURITY_OPERATOR).toMatchObject({ dataScope: 'ORGANIZATION', isPrivileged: false });
    expect([...byKey.SECURITY_OPERATOR!.permissions].sort()).toEqual(
      ['dashboard:view', 'cameras:read', 'cameras:view_live', 'attendance:self'].sort(),
    );

    expect(byKey.EMPLOYEE).toMatchObject({
      dataScope: 'SELF',
      isPrivileged: false,
      permissions: ['attendance:self'],
    });

    expect(byKey.AUDITOR).toMatchObject({ dataScope: 'ORGANIZATION', isPrivileged: false });
    expect([...byKey.AUDITOR!.permissions].sort()).toEqual(
      [
        'dashboard:view',
        'employees:read',
        'departments:read',
        'shifts:read',
        'attendance:read',
        'reports:view',
        'cameras:read',
        'sites:read',
        'users:read',
        'roles:read',
        'audit:read',
        'settings:read',
      ].sort(),
    );
  });
});

describe('principal helpers', () => {
  const p = principal([
    grant({ roleId: 'r1', permissions: ['cameras:read', 'cameras:view_live'], siteId: 'site-a' }),
    grant({ roleId: 'r2', permissions: ['cameras:read'], siteId: 'site-b' }),
    grant({ roleId: 'r3', permissions: ['users:read'], siteId: null }),
  ]);

  it('hasPermission: any-of semantics and the organization-wide requirement', () => {
    expect(hasPermission(p, 'cameras:read')).toBe(true);
    expect(hasPermission(p, 'cameras:manage')).toBe(false);
    expect(hasPermission(p, ['cameras:manage', 'users:read'])).toBe(true);
    expect(hasPermission(p, ['cameras:manage', 'roles:read'])).toBe(false);
    // A site-limited grant never satisfies an organization-wide requirement.
    expect(hasPermission(p, 'cameras:read', { organizationWide: true })).toBe(false);
    expect(hasPermission(p, 'users:read', { organizationWide: true })).toBe(true);
    expect(hasPermission(principal([]), 'users:read')).toBe(false);
  });

  it('grantsWith, permissionsOf and siteAccessFor', () => {
    expect(grantsWith(p, 'cameras:read').map((g) => g.roleId)).toEqual(['r1', 'r2']);
    expect(permissionsOf(p)).toEqual(['cameras:read', 'cameras:view_live', 'users:read']);
    expect(permissionsOf(p, { organizationWide: true })).toEqual(['users:read']);
    expect(siteAccessFor(p, 'cameras:read')).toEqual(['site-a', 'site-b']);
    expect(siteAccessFor(p, 'cameras:view_live')).toEqual(['site-a']);
    expect(siteAccessFor(p, 'users:read')).toBe('ALL');
    expect(siteAccessFor(p, ['cameras:read', 'users:read'])).toBe('ALL');
    expect(siteAccessFor(p, 'audit:read')).toEqual([]);
  });
});

describe('scope resolvers (shape)', () => {
  it('employeeScopeWhere always pins the organization', () => {
    const everything = employeeScopeWhere(
      principal([grant({ permissions: ['employees:read'] })]),
      'employees:read',
    );
    expect(everything).toEqual({ organizationId: 'org-1' });

    const site = employeeScopeWhere(
      principal([grant({ permissions: ['employees:read'], siteId: 'site-a' })]),
      'employees:read',
    );
    expect(site).toEqual({ organizationId: 'org-1', OR: [{ siteId: 'site-a' }] });

    const team = employeeScopeWhere(
      principal([grant({ permissions: ['attendance:read'], dataScope: 'TEAM' })]),
      'attendance:read',
    );
    expect(team).toEqual({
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

    const self = employeeScopeWhere(
      principal([grant({ permissions: ['attendance:self'], dataScope: 'SELF' })]),
      'attendance:self',
    );
    expect(self).toEqual({ organizationId: 'org-1', OR: [{ id: 'emp-self' }] });
  });

  it('employeeScopeWhere returns null without access', () => {
    expect(employeeScopeWhere(principal([]), 'employees:read')).toBeNull();
    expect(
      employeeScopeWhere(principal([grant({ permissions: ['users:read'] })]), 'employees:read'),
    ).toBeNull();
    const noEmployee = principal(
      [
        grant({ permissions: ['attendance:read'], dataScope: 'TEAM' }),
        grant({ permissions: ['attendance:read'], dataScope: 'SELF' }),
      ],
      null,
    );
    expect(employeeScopeWhere(noEmployee, 'attendance:read')).toBeNull();
  });

  it('cameraScopeWhere: organization-wide, site-limited (+ assignments) and none', () => {
    expect(cameraScopeWhere(principal([grant({ permissions: ['cameras:read'] })]), 'cameras:read')).toEqual({
      organizationId: 'org-1',
      deletedAt: null,
    });
    expect(
      cameraScopeWhere(
        principal([
          grant({ permissions: ['cameras:read'], siteId: 'site-a' }),
          grant({ permissions: ['cameras:read'], siteId: 'site-a' }),
          grant({ permissions: ['cameras:read'], siteId: 'site-b' }),
        ]),
        'cameras:read',
      ),
    ).toEqual({
      organizationId: 'org-1',
      deletedAt: null,
      OR: [{ siteId: { in: ['site-a', 'site-b'] } }, { assignments: { some: { userId: 'user-1' } } }],
    });
    expect(
      cameraScopeWhere(principal([grant({ permissions: ['attendance:self'] })]), 'cameras:read'),
    ).toBeNull();
  });
});

describe('realtime rooms', () => {
  it('names rooms as the contract describes', () => {
    expect(rooms.user('u')).toBe('user:u');
    expect(rooms.attendanceAll('o')).toBe('org:o:attendance:all');
    expect(rooms.attendanceSite('o', 's')).toBe('org:o:site:s:attendance');
    expect(rooms.camerasAll('o')).toBe('org:o:cameras:all');
    expect(rooms.camerasSite('o', 's')).toBe('org:o:site:s:cameras');
    expect(rooms.correctionsReview('o')).toBe('org:o:corrections:review');
    expect(rooms.correctionsReviewSite('o', 's')).toBe('org:o:site:s:corrections:review');
  });

  it('derives room membership from grants', () => {
    const p = principal([
      grant({ permissions: ['attendance:read'], dataScope: 'TEAM' }), // no attendance room
      grant({ permissions: ['attendance:read'], siteId: 'site-a' }),
      grant({ permissions: ['cameras:read'], siteId: 'site-b' }),
      grant({ permissions: ['corrections:review'], dataScope: 'TEAM' }), // no corrections room
      grant({ permissions: ['corrections:review'], dataScope: 'SELF', siteId: 'site-a' }),
      grant({ permissions: ['corrections:review'], siteId: 'site-c' }),
    ]);
    expect(roomsForPrincipal(p).sort()).toEqual(
      [
        'user:user-1',
        'session:session-1',
        'org:org-1:site:site-a:attendance',
        'org:org-1:site:site-b:cameras',
        'org:org-1:site:site-c:corrections:review',
      ].sort(),
    );
    // Only an ORGANIZATION-scoped grant without a site joins the organization-wide rooms.
    const wide = principal([
      grant({ permissions: ['attendance:read', 'corrections:review', 'cameras:read'] }),
    ]);
    expect(roomsForPrincipal(wide).sort()).toEqual(
      [
        'user:user-1',
        'session:session-1',
        'org:org-1:attendance:all',
        'org:org-1:cameras:all',
        'org:org-1:corrections:review',
      ].sort(),
    );
    expect(roomsForPrincipal(principal([])).sort()).toEqual(['session:session-1', 'user:user-1']);
  });
});

describe('pagination and sort helpers', () => {
  it('parses and bounds page / pageSize', () => {
    expect(paginationQuerySchema.parse({})).toEqual({ page: 1, pageSize: 20 });
    expect(paginationQuerySchema.parse({ page: '3', pageSize: '100' })).toEqual({ page: 3, pageSize: 100 });
    for (const bad of [
      { pageSize: '101' },
      { pageSize: '0' },
      { page: '0' },
      { page: '1.5' },
      { page: 'abc' },
    ]) {
      expect(paginationQuerySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(toSkipTake({ page: 3, pageSize: 25 })).toEqual({ skip: 50, take: 25 });
  });

  it('sortSchema enforces the per-endpoint allowlist', () => {
    const schema = sortSchema(['name', 'createdAt'], 'createdAt:desc');
    expect(schema.parse(undefined)).toEqual({ field: 'createdAt', direction: 'desc' });
    expect(schema.parse('name:asc')).toEqual({ field: 'name', direction: 'asc' });
    expect(schema.parse('name')).toEqual({ field: 'name', direction: 'asc' });
    expect(toOrderBy(schema.parse('name:desc'))).toEqual({ name: 'desc' });
    for (const bad of ['passwordHash:asc', 'name:up', 'name:asc:extra', ':asc', '']) {
      expect(schema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('paginated() builds the list envelope', () => {
    expect(paginated(['a', 'b'], { page: 2, pageSize: 2, total: 5 })).toEqual({
      data: ['a', 'b'],
      meta: { page: 2, pageSize: 2, total: 5, totalPages: 3 },
    });
    expect(paginated([], { page: 1, pageSize: 20, total: 0 }).meta.totalPages).toBe(0);
    expect(paginated([1], { page: 1, pageSize: 20, total: 1 }, { summary: { present: 1 } }).meta).toEqual({
      page: 1,
      pageSize: 20,
      total: 1,
      totalPages: 1,
      summary: { present: 1 },
    });
  });
});

describe('error mapping', () => {
  it('maps Zod errors to VALIDATION_ERROR with { path, message } details', () => {
    const result = z
      .object({ user: z.object({ email: z.string().email() }), age: z.number() })
      .safeParse({ user: { email: 'x' } });
    const error = toAppError(result.error);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error.status).toBe(400);
    expect(error.details).toEqual([
      { path: 'user.email', message: 'Invalid email address' },
      { path: 'age', message: 'Invalid input: expected number, received undefined' },
    ]);
  });

  it('maps Prisma unique violations to CONFLICT naming the camelCase field (never the tenant column)', () => {
    const error = toAppError(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['organization_id', 'employee_code'] },
      }),
    );
    expect(error).toBeInstanceOf(ConflictError);
    expect(error.status).toBe(409);
    expect(error.details).toEqual([{ path: 'employeeCode', message: 'Must be unique' }]);
  });

  it('maps Prisma "record not found" to NOT_FOUND and unknown errors to an opaque INTERNAL_ERROR', () => {
    const notFound = toAppError(
      new Prisma.PrismaClientKnownRequestError('No record', { code: 'P2025', clientVersion: 'test' }),
    );
    expect(notFound).toBeInstanceOf(NotFoundError);

    const unknown = toAppError(new Error('connect ECONNREFUSED 10.1.2.3:5432'));
    expect(unknown).toMatchObject({
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
      details: [],
    });
    expect(toAppError('a string')).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(toAppError(null)).toMatchObject({ code: 'INTERNAL_ERROR' });

    const original = new ConflictError('Overlap', [{ path: 'effectiveFrom', message: 'Overlaps' }]);
    expect(toAppError(original)).toBe(original);
  });

  it('carries Retry-After for lockout and rate limiting', () => {
    const locked = new AccountLockedError(899.2);
    expect(locked).toMatchObject({
      status: 423,
      code: 'ACCOUNT_LOCKED',
      details: [{ retryAfterSeconds: 900 }],
    });
    expect(locked.headers).toEqual({ 'Retry-After': '900' });
    const limited = new RateLimitedError(0);
    expect(limited).toMatchObject({ status: 429, code: 'RATE_LIMITED', headers: { 'Retry-After': '1' } });
    expect(limited).toBeInstanceOf(AppError);
  });
});

describe('audit metadata sanitizer', () => {
  it('drops sensitive keys at any depth and keeps the rest', () => {
    const input = {
      reason: 'Camera re-registered',
      password: 'p',
      newPassword: 'p',
      passwordHash: 'h',
      refreshToken: 't',
      mfaToken: 't',
      api_token: 't',
      clientSecret: 's',
      mfaSecretEncrypted: 's',
      tokenHash: 'h',
      credentials: { username: 'u' },
      Authorization: 'Bearer x',
      cookie: 'c',
      privateKey: 'k',
      before: {
        name: 'Lobby',
        connection: { host: '10.0.0.5', username: 'admin', password: 'x', rtspSecretPath: '/s' },
      },
      after: [{ name: 'Lobby 2', streamToken: 't' }],
    };
    expect(sanitizeAuditMetadata(input)).toEqual({
      reason: 'Camera re-registered',
      before: { name: 'Lobby', connection: { host: '10.0.0.5', username: 'admin' } },
      after: [{ name: 'Lobby 2' }],
    });
    // The input itself is not mutated.
    expect(input.before.connection.password).toBe('x');
  });

  it('normalises values that JSON cannot store', () => {
    const when = new Date('2026-11-30T08:30:00.000Z');
    expect(
      sanitizeAuditMetadata({
        when,
        big: 10n,
        nan: Number.NaN,
        missing: undefined,
        nothing: null,
        fn: () => 1,
        long: 'x'.repeat(3000),
      }),
    ).toEqual({
      when: '2026-11-30T08:30:00.000Z',
      big: '10',
      nan: null,
      nothing: null,
      fn: null,
      long: `${'x'.repeat(2000)}…`,
    });
    expect(sanitizeAuditMetadata(undefined)).toBeNull();
  });
});

describe('log redaction', () => {
  it('removes credentials, cookies and tokens from log lines', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        lines.push(chunk.toString());
        callback();
      },
    });
    const log = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, sink);

    log.info(
      {
        req: {
          headers: {
            authorization: 'Bearer abc.def',
            cookie: 'cctv_at=jwt; cctv_rt=opaque-rt-value',
            'x-csrf-token': 'csrf-value',
            host: 'api',
          },
        },
        res: { headers: { 'set-cookie': ['cctv_at=jwt'] } },
        password: 'hunter2',
        body: { newPassword: 'n', currentPassword: 'c', email: 'a@b.test' },
        camera: { connection: { secret: 's', password: 'p', host: '10.0.0.5' } },
        token: 't',
        user: { mfaToken: 'm', refreshToken: 'r', fullName: 'Kept' },
      },
      'request',
    );
    const line = lines.join('');
    for (const leaked of [
      'abc.def',
      'cctv_at=jwt',
      'opaque-rt-value',
      'csrf-value',
      'hunter2',
      '"n"',
      '"c"',
      '"s"',
      '"p"',
      '"t"',
      '"m"',
      '"r"',
    ]) {
      expect(line, leaked).not.toContain(leaked);
    }
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      req: { headers: { authorization: '[REDACTED]', cookie: '[REDACTED]', host: 'api' } },
      password: '[REDACTED]',
      body: { email: 'a@b.test' },
      camera: { connection: { host: '10.0.0.5' } },
      user: { fullName: 'Kept' },
    });
  });
});
