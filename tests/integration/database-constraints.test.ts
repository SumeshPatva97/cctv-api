import { randomBytes, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { prisma } from '../helpers/db';
import {
  createCamera,
  createEmployee,
  createOrganization,
  createSite,
  createUserWithRole,
} from '../helpers/factories';

/**
 * Proves that every hand-written rule of the initial migration (docs/DATABASE-CONSTRAINTS.md)
 * is really enforced by PostgreSQL — i.e. that a bug in application code cannot corrupt the data.
 */

async function attendanceFixture() {
  const org = await createOrganization();
  const organizationId = org.organization.id;
  const user = await createUserWithRole(org, 'EMPLOYEE');
  const employee = await createEmployee(organizationId, { userId: user.id });
  const day = await prisma.attendanceDay.create({
    data: {
      organizationId,
      employeeId: employee.id,
      localWorkDate: new Date('2026-11-30'),
      timezone: 'Asia/Kolkata',
    },
  });
  const openSession = (
    employeeId = employee.id,
    overrides: Partial<Prisma.WorkSessionUncheckedCreateInput> = {},
  ) =>
    prisma.workSession.create({
      data: {
        organizationId,
        employeeId,
        attendanceDayId: day.id,
        startedAt: new Date('2026-11-30T03:30:00.000Z'),
        source: 'EMPLOYEE_MANUAL',
        ...overrides,
      },
    });
  return { org, organizationId, user, employee, day, openSession };
}

/** Asserts a unique violation (Prisma P2002). */
async function expectUniqueViolation(operation: Promise<unknown>): Promise<void> {
  await expect(operation).rejects.toSatisfy(
    (error) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002',
  );
}

/** Asserts a CHECK violation naming the constraint. */
async function expectCheckViolation(operation: Promise<unknown>, constraint: string): Promise<void> {
  await expect(operation).rejects.toThrow(constraint);
}

describe('partial unique indexes', () => {
  it('user_roles: one organization-wide grant per (user, role); site grants are separate', async () => {
    const org = await createOrganization();
    const site = await createSite(org.organization.id);
    const otherSite = await createSite(org.organization.id);
    const user = await createUserWithRole(org, 'EMPLOYEE'); // already holds EMPLOYEE organization-wide
    const roleId = org.roles.EMPLOYEE.id;

    await expectUniqueViolation(prisma.userRole.create({ data: { userId: user.id, roleId, siteId: null } }));

    // The same role may additionally be granted per site — once per site.
    await prisma.userRole.create({ data: { userId: user.id, roleId, siteId: site.id } });
    await prisma.userRole.create({ data: { userId: user.id, roleId, siteId: otherSite.id } });
    await expectUniqueViolation(
      prisma.userRole.create({ data: { userId: user.id, roleId, siteId: site.id } }),
    );
    // Another role organization-wide is fine.
    await prisma.userRole.create({ data: { userId: user.id, roleId: org.roles.MANAGER.id, siteId: null } });
    expect(await prisma.userRole.count({ where: { userId: user.id } })).toBe(4);
  });

  it('work_sessions: at most one open, non-voided session per employee', async () => {
    const { organizationId, openSession } = await attendanceFixture();
    const first = await openSession();
    await expectUniqueViolation(openSession());

    // A different employee is unaffected.
    const colleague = await createEmployee(organizationId);
    await openSession(colleague.id);

    // Ending the session frees the slot…
    await prisma.workSession.update({
      where: { id: first.id },
      data: { endedAt: new Date('2026-11-30T11:30:00.000Z') },
    });
    const second = await openSession(undefined, { startedAt: new Date('2026-11-30T12:00:00.000Z') });
    // …and so does voiding an open one.
    await prisma.workSession.update({ where: { id: second.id }, data: { voidedAt: new Date() } });
    await openSession(undefined, { startedAt: new Date('2026-11-30T13:00:00.000Z') });
    await expectUniqueViolation(openSession(undefined, { startedAt: new Date('2026-11-30T14:00:00.000Z') }));
  });

  it('work_sessions: simultaneous check-ins cannot both succeed', async () => {
    const { openSession } = await attendanceFixture();
    const results = await Promise.allSettled([openSession(), openSession(), openSession()]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(2);
  });

  it('breaks: at most one open break per work session', async () => {
    const { organizationId, employee, openSession } = await attendanceFixture();
    const session = await openSession();
    const startBreak = (startedAt: string) =>
      prisma.break.create({
        data: {
          organizationId,
          workSessionId: session.id,
          employeeId: employee.id,
          startedAt: new Date(startedAt),
        },
      });

    const first = await startBreak('2026-11-30T05:00:00.000Z');
    await expectUniqueViolation(startBreak('2026-11-30T05:05:00.000Z'));

    await prisma.break.update({
      where: { id: first.id },
      data: { endedAt: new Date('2026-11-30T05:15:00.000Z') },
    });
    await startBreak('2026-11-30T07:00:00.000Z'); // a second break after the first ended
    expect(await prisma.break.count({ where: { workSessionId: session.id } })).toBe(2);
  });
});

describe('CHECK constraints', () => {
  it('work_sessions.ended_at must not precede started_at', async () => {
    const { openSession } = await attendanceFixture();
    await expectCheckViolation(
      openSession(undefined, { endedAt: new Date('2026-11-30T03:29:59.000Z') }),
      'work_sessions_ended_at_not_before_started_at_check',
    );
    const session = await openSession();
    await expectCheckViolation(
      prisma.workSession.update({
        where: { id: session.id },
        data: { endedAt: new Date('2026-11-29T00:00:00.000Z') },
      }),
      'work_sessions_ended_at_not_before_started_at_check',
    );
    // Equal timestamps are allowed (zero-length session).
    await prisma.workSession.update({ where: { id: session.id }, data: { endedAt: session.startedAt } });
  });

  it('breaks.ended_at must not precede started_at', async () => {
    const { organizationId, employee, openSession } = await attendanceFixture();
    const session = await openSession();
    await expectCheckViolation(
      prisma.break.create({
        data: {
          organizationId,
          workSessionId: session.id,
          employeeId: employee.id,
          startedAt: new Date('2026-11-30T05:00:00.000Z'),
          endedAt: new Date('2026-11-30T04:59:00.000Z'),
        },
      }),
      'breaks_ended_at_not_before_started_at_check',
    );
  });

  it('stream_sessions.expires_at must be after created_at', async () => {
    const org = await createOrganization();
    const site = await createSite(org.organization.id);
    const user = await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: site.id });
    const camera = await createCamera(org.organization.id, site.id);
    const create = (expiresAt: Date) =>
      prisma.streamSession.create({
        data: {
          organizationId: org.organization.id,
          cameraId: camera.id,
          userId: user.id,
          tokenHash: randomBytes(32).toString('hex'),
          expiresAt,
        },
      });

    await expectCheckViolation(
      create(new Date(Date.now() - 60_000)),
      'stream_sessions_expires_at_after_created_at_check',
    );
    await create(new Date(Date.now() + 300_000));
  });

  it('shifts: local times must be HH:mm and grace minutes non-negative', async () => {
    const org = await createOrganization();
    const create = (overrides: Partial<Prisma.ShiftUncheckedCreateInput>) =>
      prisma.shift.create({
        data: {
          organizationId: org.organization.id,
          name: `Shift ${randomUUID()}`,
          startLocalTime: '09:00',
          endLocalTime: '18:00',
          ...overrides,
        },
      });

    for (const bad of ['24:00', '9:00', '09:60', '0900', 'ab:cd', '09:0']) {
      await expectCheckViolation(create({ startLocalTime: bad }), 'shifts_start_local_time_format_check');
      await expectCheckViolation(create({ endLocalTime: bad }), 'shifts_end_local_time_format_check');
    }
    await expectCheckViolation(
      create({ lateGraceMinutes: -1 }),
      'shifts_late_grace_minutes_non_negative_check',
    );

    for (const good of ['00:00', '09:05', '19:59', '23:59'])
      await create({ startLocalTime: good, endLocalTime: good });
    await create({ startLocalTime: '22:00', endLocalTime: '06:00', lateGraceMinutes: 0 }); // overnight is valid
  });

  it('attendance_days: counters can never be negative', async () => {
    const { day } = await attendanceFixture();
    const counters = {
      grossWorkSeconds: 'attendance_days_gross_work_seconds_non_negative_check',
      breakSeconds: 'attendance_days_break_seconds_non_negative_check',
      deductedBreakSeconds: 'attendance_days_deducted_break_seconds_non_negative_check',
      netWorkSeconds: 'attendance_days_net_work_seconds_non_negative_check',
      lateMinutes: 'attendance_days_late_minutes_non_negative_check',
    } as const;
    for (const [field, constraint] of Object.entries(counters)) {
      await expectCheckViolation(
        prisma.attendanceDay.update({ where: { id: day.id }, data: { [field]: -1 } }),
        constraint,
      );
    }
    await prisma.attendanceDay.update({
      where: { id: day.id },
      data: {
        grossWorkSeconds: 28_800,
        breakSeconds: 1800,
        deductedBreakSeconds: 1800,
        netWorkSeconds: 27_000,
        lateMinutes: 0,
      },
    });
  });
});

describe('append-only triggers', () => {
  it('audit_logs rejects UPDATE and DELETE but accepts INSERT', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const row = await prisma.auditLog.create({
      data: {
        organizationId: org.organization.id,
        actorUserId: user.id,
        action: 'test.created',
        entityType: 'test',
      },
    });

    await expect(
      prisma.auditLog.update({ where: { id: row.id }, data: { action: 'test.tampered' } }),
    ).rejects.toThrow(/append-only: UPDATE is not allowed/);
    await expect(prisma.auditLog.updateMany({ data: { metadata: { forged: true } } })).rejects.toThrow(
      /append-only/,
    );
    await expect(prisma.auditLog.delete({ where: { id: row.id } })).rejects.toThrow(
      /append-only: DELETE is not allowed/,
    );
    await expect(prisma.auditLog.deleteMany({})).rejects.toThrow(/append-only/);
    await expect(prisma.$executeRaw`UPDATE audit_logs SET action = 'raw.tampered'`).rejects.toThrow(
      /append-only/,
    );
    await expect(prisma.$executeRaw`DELETE FROM audit_logs`).rejects.toThrow(/append-only/);

    const stored = await prisma.auditLog.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored.action).toBe('test.created');
    expect(stored.metadata).toBeNull();
  });

  it('audit rows also survive attempts to delete their actor or organization', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    await prisma.auditLog.create({
      data: {
        organizationId: org.organization.id,
        actorUserId: user.id,
        action: 'test.created',
        entityType: 'test',
      },
    });
    await expect(prisma.user.delete({ where: { id: user.id } })).rejects.toThrow();
    await expect(prisma.organization.delete({ where: { id: org.organization.id } })).rejects.toThrow();
    expect(await prisma.auditLog.count()).toBe(1);
  });

  it('attendance_events rejects UPDATE and DELETE but accepts INSERT', async () => {
    const { organizationId, employee, day } = await attendanceFixture();
    const event = await prisma.attendanceEvent.create({
      data: {
        organizationId,
        employeeId: employee.id,
        attendanceDayId: day.id,
        eventType: 'CHECK_IN',
        occurredAt: new Date('2026-11-30T03:30:00.000Z'),
        source: 'EMPLOYEE_MANUAL',
      },
    });

    await expect(
      prisma.attendanceEvent.update({
        where: { id: event.id },
        data: { occurredAt: new Date('2026-11-30T03:00:00.000Z') },
      }),
    ).rejects.toThrow(/append-only: UPDATE is not allowed/);
    await expect(prisma.attendanceEvent.delete({ where: { id: event.id } })).rejects.toThrow(
      /append-only: DELETE is not allowed/,
    );
    await expect(prisma.$executeRaw`DELETE FROM attendance_events`).rejects.toThrow(/append-only/);

    const stored = await prisma.attendanceEvent.findUniqueOrThrow({ where: { id: event.id } });
    expect(stored.occurredAt.toISOString()).toBe('2026-11-30T03:30:00.000Z');
    expect(await prisma.attendanceEvent.count()).toBe(1);
  });

  it('a failed tamper attempt inside a transaction rolls the whole transaction back', async () => {
    const org = await createOrganization();
    const site = await createSite(org.organization.id, { name: 'Before' });
    const row = await prisma.auditLog.create({
      data: { organizationId: org.organization.id, action: 'test.created', entityType: 'test' },
    });
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.site.update({ where: { id: site.id }, data: { name: 'After' } });
        await tx.auditLog.delete({ where: { id: row.id } });
      }),
    ).rejects.toThrow(/append-only/);
    expect((await prisma.site.findUniqueOrThrow({ where: { id: site.id } })).name).toBe('Before');
  });
});
