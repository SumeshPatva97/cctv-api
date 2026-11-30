import type { Prisma } from '@prisma/client';
import type { DbClient } from '../../common/db/prisma';
import { scheduleShiftSelect, zoneOf } from '../employees/employees.schedule';

/** Explicit Prisma queries of the attendance module. */

/**
 * Interactive-transaction limits for attendance writes: requests for one employee queue on the
 * employee row lock, so allow some waiting before giving up.
 */
export const ATTENDANCE_TX = { maxWait: 10_000, timeout: 20_000 } as const;

/**
 * Serializes every attendance write of one employee: the row lock is held until the surrounding
 * transaction ends, so two simultaneous requests can never both see "no open session".
 * (The partial unique indexes remain the backstop.)
 */
export async function lockEmployee(tx: Prisma.TransactionClient, employeeId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM employees WHERE id = ${employeeId}::uuid FOR UPDATE`;
}

export type EmployeeContext = {
  id: string;
  organizationId: string;
  userId: string | null;
  siteId: string | null;
  managerId: string | null;
  departmentId: string | null;
  status: 'ACTIVE' | 'INACTIVE' | 'TERMINATED';
  /** Site timezone, falling back to the organization timezone. */
  zone: string;
  organizationTimezone: string;
};

/** Tenant-scoped: an employee of another organization is simply not found. */
export async function loadEmployeeContext(
  db: DbClient,
  organizationId: string,
  employeeId: string,
): Promise<EmployeeContext | null> {
  const employee = await db.employee.findFirst({
    where: { id: employeeId, organizationId },
    select: {
      id: true,
      organizationId: true,
      userId: true,
      siteId: true,
      managerId: true,
      departmentId: true,
      status: true,
      site: { select: { timezone: true } },
      organization: { select: { timezone: true } },
    },
  });
  if (!employee) return null;
  return {
    id: employee.id,
    organizationId: employee.organizationId,
    userId: employee.userId,
    siteId: employee.siteId,
    managerId: employee.managerId,
    departmentId: employee.departmentId,
    status: employee.status,
    zone: zoneOf(employee.site?.timezone, employee.organization.timezone),
    organizationTimezone: employee.organization.timezone,
  };
}

export const sessionInclude = {
  breaks: { orderBy: { startedAt: 'asc' } },
} satisfies Prisma.WorkSessionInclude;
export type SessionRecord = Prisma.WorkSessionGetPayload<{ include: typeof sessionInclude }>;

/** The employee's open (not ended, not voided) work session, with its breaks. */
export function findOpenSession(db: DbClient, employeeId: string): Promise<SessionRecord | null> {
  return db.workSession.findFirst({
    where: { employeeId, endedAt: null, voidedAt: null },
    include: sessionInclude,
  });
}

export const dayInclude = {
  employee: {
    select: {
      id: true,
      employeeCode: true,
      firstName: true,
      lastName: true,
      departmentId: true,
      department: { select: { name: true } },
    },
  },
  shift: { select: scheduleShiftSelect },
} satisfies Prisma.AttendanceDayInclude;
export type DayRecord = Prisma.AttendanceDayGetPayload<{ include: typeof dayInclude }>;

export const dayWithSessionsInclude = {
  ...dayInclude,
  workSessions: { include: sessionInclude, orderBy: { startedAt: 'asc' } },
} satisfies Prisma.AttendanceDayInclude;
export type DayWithSessions = Prisma.AttendanceDayGetPayload<{ include: typeof dayWithSessionsInclude }>;

export const eventInclude = {
  actor: { select: { id: true, fullName: true } },
} satisfies Prisma.AttendanceEventInclude;
export type EventRecord = Prisma.AttendanceEventGetPayload<{ include: typeof eventInclude }>;

export const correctionInclude = {
  employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, userId: true } },
  reviewedBy: { select: { id: true, fullName: true } },
} satisfies Prisma.CorrectionRequestInclude;
export type CorrectionRecord = Prisma.CorrectionRequestGetPayload<{ include: typeof correctionInclude }>;
