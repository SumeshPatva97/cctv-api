import { randomBytes, randomUUID } from 'node:crypto';
import type { BreakType, Employee, Prisma, Shift, Site, User } from '@prisma/client';
import { DateTime } from 'luxon';
import { afterEach } from 'vitest';
import type { SystemRoleKey } from '../../src/common/auth/permissions';
import { prisma } from '../../src/common/db/prisma';
import { clock } from '../../src/common/utils/clock';
import * as engine from '../../src/modules/attendance/attendance.engine';
import type { BreakPolicy } from '../../src/modules/shifts/shifts.rules';
import type { ApiClient } from './api';
import { createEmployee, createUserWithRole, type TestOrganization } from './factories';

/**
 * Workforce / attendance test helpers (Phase B). Time is controlled through the injected
 * server clock — never through fake timers — so database and HTTP timers keep working.
 */

const unique = (prefix: string) => `${prefix}-${randomBytes(4).toString('hex')}`;

/** A wall-clock time in a zone as an instant: `at('2026-11-30 09:00', 'Asia/Kolkata')`. */
export function at(local: string, zone = 'Asia/Kolkata'): Date {
  const parsed = DateTime.fromFormat(local, 'yyyy-MM-dd HH:mm', { zone });
  if (!parsed.isValid) throw new Error(`at(): cannot parse "${local}" (expected "yyyy-MM-dd HH:mm")`);
  return parsed.toJSDate();
}

/** Freezes the server clock at a local wall-clock time (see `at`). Returns the instant. */
export function setClock(local: string | Date, zone = 'Asia/Kolkata'): Date {
  const instant = typeof local === 'string' ? at(local, zone) : local;
  clock.set(instant);
  return instant;
}

/** Call once at the top of a test file that moves the clock: restores real time after each test. */
export function useControlledClock(): void {
  afterEach(() => clock.reset());
}

export function createShift(
  organizationId: string,
  overrides: Partial<{
    name: string;
    startLocalTime: string;
    endLocalTime: string;
    workDays: number[];
    lateGraceMinutes: number;
    breakPolicy: BreakPolicy;
    status: 'ACTIVE' | 'ARCHIVED';
  }> = {},
): Promise<Shift> {
  return prisma.shift.create({
    data: {
      organizationId,
      name: overrides.name ?? unique('Shift'),
      startLocalTime: overrides.startLocalTime ?? '09:00',
      endLocalTime: overrides.endLocalTime ?? '18:00',
      workDays: overrides.workDays ?? [1, 2, 3, 4, 5],
      lateGraceMinutes: overrides.lateGraceMinutes ?? 10,
      breakPolicy: (overrides.breakPolicy ?? {
        paidBreakTypes: [],
        paidBreakMinutesCap: null,
      }) as Prisma.InputJsonValue,
      status: overrides.status ?? 'ACTIVE',
    },
  });
}

/** Direct assignment row (no auto-close logic): `assignShift(employee, shift, '2026-01-01')`. */
export function assignShift(
  employee: Pick<Employee, 'id' | 'organizationId'>,
  shift: Pick<Shift, 'id'>,
  effectiveFrom = '2020-01-01',
  effectiveTo: string | null = null,
) {
  return prisma.employeeShiftAssignment.create({
    data: {
      organizationId: employee.organizationId,
      employeeId: employee.id,
      shiftId: shift.id,
      effectiveFrom: new Date(`${effectiveFrom}T00:00:00.000Z`),
      effectiveTo: effectiveTo ? new Date(`${effectiveTo}T00:00:00.000Z`) : null,
    },
  });
}

export type Worker = { user: User; employee: Employee };

/** A user with a system role and a linked ACTIVE employee record. */
export async function createWorker(
  org: TestOrganization,
  options: {
    role?: SystemRoleKey;
    site?: Site | null;
    managerId?: string | null;
    departmentId?: string | null;
    shift?: Shift | null;
    firstName?: string;
    lastName?: string;
    /** Limit the role grant to this site. */
    grantSiteId?: string | null;
  } = {},
): Promise<Worker> {
  const user = await createUserWithRole(org, options.role ?? 'EMPLOYEE', {
    siteId: options.grantSiteId ?? null,
  });
  const employee = await createEmployee(org.organization.id, {
    userId: user.id,
    siteId: options.site?.id ?? null,
    managerId: options.managerId ?? null,
    departmentId: options.departmentId ?? null,
    firstName: options.firstName,
    lastName: options.lastName,
  });
  if (options.shift) await assignShift(employee, options.shift);
  return { user, employee };
}

export type RecordedBreak = { type?: BreakType; start: Date; end: Date | null };

/**
 * Records a work session through the REAL attendance engine (the code path the API uses), at
 * explicit instants: check-in, breaks, and — unless `end` is null — check-out.
 */
export async function recordSession(
  employee: Pick<Employee, 'id' | 'organizationId' | 'userId'>,
  start: Date,
  end: Date | null,
  breaks: RecordedBreak[] = [],
): Promise<string> {
  const base = {
    organizationId: employee.organizationId,
    employeeId: employee.id,
    actorUserId: employee.userId,
  };
  const { attendanceDayId } = await engine.checkIn({ ...base, at: start });
  for (const item of breaks) {
    await engine.startBreak({ ...base, at: item.start, breakType: item.type ?? 'REST' });
    if (item.end) await engine.endBreak({ ...base, at: item.end });
  }
  if (end) await engine.checkOut({ ...base, at: end });
  return attendanceDayId;
}

/** POST an attendance action with a fresh (or given) Idempotency-Key. */
export function act(
  client: ApiClient,
  action: 'check-in' | 'check-out' | 'breaks/start' | 'breaks/end',
  body: object = {},
  idempotencyKey: string = randomUUID(),
) {
  return client.post(`/api/v1/attendance/${action}`, body).set('Idempotency-Key', idempotencyKey);
}

export const dayOf = (id: string) => prisma.attendanceDay.findUniqueOrThrow({ where: { id } });
