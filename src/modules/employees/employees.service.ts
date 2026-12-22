import type { Prisma } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import { grantsWith, type Principal } from '../../common/auth/principal';
import { employeeScopeWhere, isEmployeeInScope } from '../../common/auth/scope';
import { isUniqueViolation, prisma, uniqueViolationFields, type DbClient } from '../../common/db/prisma';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableError,
  type ErrorDetail,
} from '../../common/errors';
import { clock } from '../../common/utils/clock';
import { addDays, dbDateToIso, isoToDbDate, localDateOf, type IsoDate } from '../../common/utils/dates';
import { paginated, toSkipTake, type PaginatedResponse } from '../../common/validation';
import { assignmentOn, loadAssignments, zoneOf, type ScheduleAssignment } from './employees.schedule';
import type {
  CreateAssignmentBody,
  CreateEmployeeBody,
  EmployeeDto,
  ListEmployeesQuery,
  ShiftAssignmentDto,
  UpdateEmployeeBody,
} from './employees.schema';

const include = {
  department: { select: { id: true, name: true } },
  manager: { select: { id: true, firstName: true, lastName: true } },
  site: { select: { id: true, name: true, timezone: true } },
  user: { select: { id: true, email: true, status: true } },
} satisfies Prisma.EmployeeInclude;

type EmployeeRecord = Prisma.EmployeeGetPayload<{ include: typeof include }>;

function toEmployeeDto(employee: EmployeeRecord, current: ScheduleAssignment | null): EmployeeDto {
  return {
    id: employee.id,
    employeeCode: employee.employeeCode,
    firstName: employee.firstName,
    lastName: employee.lastName,
    email: employee.email,
    phone: employee.phone,
    jobTitle: employee.jobTitle,
    status: employee.status,
    hireDate: employee.hireDate ? dbDateToIso(employee.hireDate) : null,
    terminationDate: employee.terminationDate ? dbDateToIso(employee.terminationDate) : null,
    departmentId: employee.departmentId,
    department: employee.department,
    managerId: employee.managerId,
    manager: employee.manager,
    siteId: employee.siteId,
    site: employee.site ? { id: employee.site.id, name: employee.site.name } : null,
    userId: employee.userId,
    user: employee.user,
    currentShift: current
      ? {
          assignmentId: current.id,
          shiftId: current.shift.id,
          name: current.shift.name,
          startLocalTime: current.shift.startLocalTime,
          endLocalTime: current.shift.endLocalTime,
        }
      : null,
    createdAt: employee.createdAt.toISOString(),
    updatedAt: employee.updatedAt.toISOString(),
  };
}

const auditView = (employee: EmployeeRecord) => ({
  employeeCode: employee.employeeCode,
  firstName: employee.firstName,
  lastName: employee.lastName,
  email: employee.email,
  phone: employee.phone,
  jobTitle: employee.jobTitle,
  status: employee.status,
  hireDate: employee.hireDate ? dbDateToIso(employee.hireDate) : null,
  terminationDate: employee.terminationDate ? dbDateToIso(employee.terminationDate) : null,
  departmentId: employee.departmentId,
  managerId: employee.managerId,
  siteId: employee.siteId,
  userId: employee.userId,
});

async function organizationTimezone(db: DbClient, organizationId: string): Promise<string> {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { timezone: true },
  });
  return organization?.timezone ?? 'UTC';
}

/** DTOs with `currentShift` resolved for each employee's own local date (one query for all). */
async function toDtos(
  db: DbClient,
  organizationId: string,
  employees: EmployeeRecord[],
): Promise<EmployeeDto[]> {
  if (employees.length === 0) return [];
  const timezone = await organizationTimezone(db, organizationId);
  const now = clock.now();
  const todayOf = new Map(
    employees.map((employee) => [employee.id, localDateOf(now, zoneOf(employee.site?.timezone, timezone))]),
  );
  const dates = [...todayOf.values()].sort();
  const assignments = await loadAssignments(
    db,
    employees.map((employee) => employee.id),
    dates[0] as IsoDate,
    dates[dates.length - 1] as IsoDate,
  );
  return employees.map((employee) =>
    toEmployeeDto(employee, assignmentOn(assignments.get(employee.id), todayOf.get(employee.id) as IsoDate)),
  );
}

// ───────────────────────── queries ─────────────────────────

export async function listEmployees(
  principal: Principal,
  query: ListEmployeesQuery,
): Promise<PaginatedResponse<EmployeeDto>> {
  const scope = employeeScopeWhere(principal, 'employees:read');
  if (!scope) {
    // The permission is held (route guard) but nothing is in scope, e.g. a TEAM grant without an employee record.
    return paginated([], { page: query.page, pageSize: query.pageSize, total: 0 });
  }
  const where: Prisma.EmployeeWhereInput = {
    AND: [
      scope,
      query.status ? { status: query.status } : {},
      query.departmentId ? { departmentId: query.departmentId } : {},
      query.siteId ? { siteId: query.siteId } : {},
      query.managerId ? { managerId: query.managerId } : {},
      query.q
        ? {
            OR: [
              { firstName: { contains: query.q, mode: 'insensitive' } },
              { lastName: { contains: query.q, mode: 'insensitive' } },
              { employeeCode: { contains: query.q, mode: 'insensitive' } },
              { email: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {},
    ],
  };
  const [employees, total] = await Promise.all([
    prisma.employee.findMany({
      where,
      include,
      orderBy: [{ [query.sort.field]: query.sort.direction }, { id: 'asc' }],
      ...toSkipTake(query),
    }),
    prisma.employee.count({ where }),
  ]);
  return paginated(await toDtos(prisma, principal.organizationId, employees), {
    page: query.page,
    pageSize: query.pageSize,
    total,
  });
}

/** Loads an employee inside the caller's scope for `permission`; anything else is a 404. */
async function loadInScope(
  db: DbClient,
  principal: Principal,
  permission: 'employees:read' | 'employees:manage',
  employeeId: string,
): Promise<EmployeeRecord> {
  if (grantsWith(principal, permission).length === 0) throw new ForbiddenError();
  const scope = employeeScopeWhere(principal, permission);
  const employee = scope
    ? await db.employee.findFirst({ where: { AND: [scope, { id: employeeId }] }, include })
    : null;
  if (!employee) throw new NotFoundError('Employee not found');
  return employee;
}

export async function getEmployee(principal: Principal, employeeId: string): Promise<EmployeeDto> {
  const employee = await loadInScope(prisma, principal, 'employees:read', employeeId);
  const [dto] = await toDtos(prisma, principal.organizationId, [employee]);
  return dto as EmployeeDto;
}

/** The caller's own employee record (no permission needed beyond a session). */
export async function getOwnEmployee(principal: Principal): Promise<EmployeeDto> {
  const employee = principal.employeeId
    ? await prisma.employee.findFirst({
        where: { id: principal.employeeId, organizationId: principal.organizationId },
        include,
      })
    : null;
  if (!employee) throw new NotFoundError('Your account is not linked to an employee record');
  const [dto] = await toDtos(prisma, principal.organizationId, [employee]);
  return dto as EmployeeDto;
}

// ───────────────────────── mutations ─────────────────────────

type References = {
  departmentId?: string | null;
  managerId?: string | null;
  siteId?: string | null;
  userId?: string | null;
};

/** Ids in a request body must exist inside the caller's organization (422 otherwise). */
async function assertReferences(db: DbClient, organizationId: string, refs: References): Promise<void> {
  const details: ErrorDetail[] = [];
  const [department, manager, site, user] = await Promise.all([
    refs.departmentId
      ? db.department.findFirst({ where: { id: refs.departmentId, organizationId }, select: { id: true } })
      : null,
    refs.managerId
      ? db.employee.findFirst({ where: { id: refs.managerId, organizationId }, select: { id: true } })
      : null,
    refs.siteId
      ? db.site.findFirst({ where: { id: refs.siteId, organizationId }, select: { id: true } })
      : null,
    refs.userId
      ? db.user.findFirst({ where: { id: refs.userId, organizationId }, select: { id: true } })
      : null,
  ]);
  if (refs.departmentId && !department)
    details.push({ path: 'departmentId', message: 'Department not found' });
  if (refs.managerId && !manager) details.push({ path: 'managerId', message: 'Employee not found' });
  if (refs.siteId && !site) details.push({ path: 'siteId', message: 'Site not found' });
  if (refs.userId && !user) details.push({ path: 'userId', message: 'User not found' });
  if (details.length > 0) throw new UnprocessableError('One or more references are invalid', details);
}

/** Refuses a manager chain that leads back to the employee. */
async function assertNoReportingCycle(db: DbClient, employeeId: string, managerId: string): Promise<void> {
  const cycle = () =>
    new UnprocessableError('This manager would create a reporting cycle', [
      { path: 'managerId', message: 'An employee cannot report to themselves, directly or indirectly' },
    ]);
  let cursor: string | null = managerId;
  for (let depth = 0; cursor !== null && depth < 50; depth += 1) {
    if (cursor === employeeId) throw cycle();
    const next: { managerId: string | null } | null = await db.employee.findUnique({
      where: { id: cursor },
      select: { managerId: true },
    });
    cursor = next?.managerId ?? null;
  }
}

function mapUniqueViolation(error: unknown): never {
  if (isUniqueViolation(error)) {
    const fields = uniqueViolationFields(error).join(',');
    if (fields.includes('user_id') || fields.includes('userId')) {
      throw new ConflictError('This login is already linked to another employee', [
        { path: 'userId', message: 'Already linked to another employee' },
      ]);
    }
    throw new ConflictError('An employee with this code already exists', [
      { path: 'employeeCode', message: 'Must be unique' },
    ]);
  }
  throw error;
}

const outOfOwnScope = () =>
  new ForbiddenError('You can only create or move employees within the scope you manage');

export async function createEmployee(principal: Principal, body: CreateEmployeeBody): Promise<EmployeeDto> {
  const organizationId = principal.organizationId;
  await assertReferences(prisma, organizationId, body);
  try {
    return await prisma.$transaction(async (tx) => {
      const created = await tx.employee.create({
        data: {
          organizationId,
          employeeCode: body.employeeCode,
          firstName: body.firstName,
          lastName: body.lastName,
          email: body.email ?? null,
          phone: body.phone ?? null,
          jobTitle: body.jobTitle ?? null,
          departmentId: body.departmentId ?? null,
          managerId: body.managerId ?? null,
          siteId: body.siteId ?? null,
          hireDate: body.hireDate ? isoToDbDate(body.hireDate) : null,
          status: body.status ?? 'ACTIVE',
        },
        select: { id: true },
      });
      // A site-limited manager may only create employees that end up inside their own scope.
      if (!(await isEmployeeInScope(tx, principal, 'employees:manage', created.id))) throw outOfOwnScope();

      const employee = await tx.employee.findUniqueOrThrow({ where: { id: created.id }, include });
      await audit.record(tx, {
        action: 'employee.created',
        entityType: 'employee',
        entityId: employee.id,
        metadata: { after: auditView(employee) },
      });
      const [dto] = await toDtos(tx, organizationId, [employee]);
      return dto as EmployeeDto;
    });
  } catch (error) {
    return mapUniqueViolation(error);
  }
}

export async function updateEmployee(
  principal: Principal,
  employeeId: string,
  body: UpdateEmployeeBody,
): Promise<EmployeeDto> {
  const organizationId = principal.organizationId;
  try {
    return await prisma.$transaction(async (tx) => {
      const before = await loadInScope(tx, principal, 'employees:manage', employeeId);
      await assertReferences(tx, organizationId, body);
      if (body.managerId) await assertNoReportingCycle(tx, before.id, body.managerId);

      // Which employee a login acts as decides whose attendance it records and which record the
      // "not your own attendance" rules protect. Nobody links, re-points or unlinks their own login.
      const linkChanges = body.userId !== undefined && body.userId !== before.userId;
      if (linkChanges && (before.userId === principal.userId || body.userId === principal.userId)) {
        throw new ForbiddenError(
          'You cannot change the employee record your own login is linked to; ask another administrator',
        );
      }

      if (body.userId && body.userId !== before.userId) {
        const linked = await tx.employee.findFirst({ where: { userId: body.userId }, select: { id: true } });
        if (linked) {
          throw new ConflictError('This login is already linked to another employee', [
            { path: 'userId', message: 'Already linked to another employee' },
          ]);
        }
      }
      const hireDate =
        body.hireDate !== undefined ? body.hireDate : before.hireDate && dbDateToIso(before.hireDate);
      const terminationDate =
        body.terminationDate !== undefined
          ? body.terminationDate
          : before.terminationDate && dbDateToIso(before.terminationDate);
      if (hireDate && terminationDate && terminationDate < hireDate) {
        throw new UnprocessableError('Termination date must not be before the hire date', [
          { path: 'terminationDate', message: 'Must not be before hireDate' },
        ]);
      }

      const toDate = (value: string | null) => (value === null ? null : isoToDbDate(value));
      await tx.employee.update({
        where: { id: before.id },
        data: {
          ...(body.employeeCode !== undefined ? { employeeCode: body.employeeCode } : {}),
          ...(body.firstName !== undefined ? { firstName: body.firstName } : {}),
          ...(body.lastName !== undefined ? { lastName: body.lastName } : {}),
          ...(body.email !== undefined ? { email: body.email } : {}),
          ...(body.phone !== undefined ? { phone: body.phone } : {}),
          ...(body.jobTitle !== undefined ? { jobTitle: body.jobTitle } : {}),
          ...(body.departmentId !== undefined ? { departmentId: body.departmentId } : {}),
          ...(body.managerId !== undefined ? { managerId: body.managerId } : {}),
          ...(body.siteId !== undefined ? { siteId: body.siteId } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          ...(body.hireDate !== undefined ? { hireDate: toDate(body.hireDate) } : {}),
          ...(body.terminationDate !== undefined ? { terminationDate: toDate(body.terminationDate) } : {}),
          ...(body.userId !== undefined ? { userId: body.userId } : {}),
        },
      });
      if (!(await isEmployeeInScope(tx, principal, 'employees:manage', before.id))) throw outOfOwnScope();

      const after = await tx.employee.findUniqueOrThrow({ where: { id: before.id }, include });
      await audit.record(tx, {
        action: 'employee.updated',
        entityType: 'employee',
        entityId: after.id,
        metadata: { before: auditView(before), after: auditView(after) },
      });
      const [dto] = await toDtos(tx, organizationId, [after]);
      return dto as EmployeeDto;
    });
  } catch (error) {
    return mapUniqueViolation(error);
  }
}

// ───────────────────────── shift assignments ─────────────────────────

const assignmentInclude = {
  shift: { select: { id: true, name: true, startLocalTime: true, endLocalTime: true } },
} satisfies Prisma.EmployeeShiftAssignmentInclude;
type AssignmentRecord = Prisma.EmployeeShiftAssignmentGetPayload<{ include: typeof assignmentInclude }>;

function toAssignmentDto(assignment: AssignmentRecord): ShiftAssignmentDto {
  return {
    id: assignment.id,
    employeeId: assignment.employeeId,
    shiftId: assignment.shiftId,
    shift: assignment.shift,
    effectiveFrom: dbDateToIso(assignment.effectiveFrom),
    effectiveTo: assignment.effectiveTo ? dbDateToIso(assignment.effectiveTo) : null,
    createdAt: assignment.createdAt.toISOString(),
  };
}

/** Readable with `employees:read` in scope, or for the caller's own employee record. */
export async function listAssignments(
  principal: Principal,
  employeeId: string,
): Promise<ShiftAssignmentDto[]> {
  const isOwn = principal.employeeId === employeeId;
  if (!isOwn) await loadInScope(prisma, principal, 'employees:read', employeeId);
  const assignments = await prisma.employeeShiftAssignment.findMany({
    where: { employeeId, organizationId: principal.organizationId },
    include: assignmentInclude,
    orderBy: [{ effectiveFrom: 'desc' }, { id: 'asc' }],
  });
  return assignments.map(toAssignmentDto);
}

/**
 * Serializes every schedule change of one employee (row lock held until the transaction ends),
 * so two simultaneous assignments cannot both pass the overlap check.
 */
async function lockEmployee(db: DbClient, employeeId: string): Promise<void> {
  await db.$queryRaw`SELECT id FROM employees WHERE id = ${employeeId}::uuid FOR UPDATE`;
}

/**
 * Adds a date-effective assignment. An open-ended assignment that started earlier is closed
 * the day before `effectiveFrom`; any remaining overlap with another assignment is a 409.
 */
export async function createAssignment(
  principal: Principal,
  employeeId: string,
  body: CreateAssignmentBody,
): Promise<ShiftAssignmentDto> {
  const organizationId = principal.organizationId;
  return prisma.$transaction(async (tx) => {
    const employee = await loadInScope(tx, principal, 'employees:manage', employeeId);
    await lockEmployee(tx, employee.id);

    const shift = await tx.shift.findFirst({
      where: { id: body.shiftId, organizationId },
      select: { id: true, name: true, status: true },
    });
    if (!shift)
      throw new UnprocessableError('Shift not found', [{ path: 'shiftId', message: 'Shift not found' }]);
    if (shift.status !== 'ACTIVE') {
      throw new UnprocessableError('An archived shift cannot be assigned', [
        { path: 'shiftId', message: 'Shift is archived' },
      ]);
    }

    const from = body.effectiveFrom;
    const to = body.effectiveTo ?? null;
    const existing = await tx.employeeShiftAssignment.findMany({ where: { employeeId: employee.id } });

    let closed: { id: string; effectiveTo: IsoDate } | null = null;
    const open = existing.find((assignment) => assignment.effectiveTo === null);
    if (open && dbDateToIso(open.effectiveFrom) < from) {
      closed = { id: open.id, effectiveTo: addDays(from, -1) };
    }

    const overlapping = existing.some((assignment) => {
      const otherFrom = dbDateToIso(assignment.effectiveFrom);
      const otherTo =
        closed && assignment.id === closed.id
          ? closed.effectiveTo
          : assignment.effectiveTo
            ? dbDateToIso(assignment.effectiveTo)
            : null;
      return (to === null || otherFrom <= to) && (otherTo === null || otherTo >= from);
    });
    if (overlapping) {
      throw new ConflictError('The assignment overlaps another shift assignment of this employee', [
        { path: 'effectiveFrom', message: 'Overlaps an existing assignment' },
      ]);
    }

    if (closed) {
      await tx.employeeShiftAssignment.update({
        where: { id: closed.id },
        data: { effectiveTo: isoToDbDate(closed.effectiveTo) },
      });
    }
    const created = await tx.employeeShiftAssignment.create({
      data: {
        organizationId,
        employeeId: employee.id,
        shiftId: shift.id,
        effectiveFrom: isoToDbDate(from),
        effectiveTo: to ? isoToDbDate(to) : null,
      },
      include: assignmentInclude,
    });
    await audit.record(tx, {
      action: 'employee.shift_assigned',
      entityType: 'employee',
      entityId: employee.id,
      metadata: {
        assignmentId: created.id,
        shiftId: shift.id,
        shiftName: shift.name,
        effectiveFrom: from,
        effectiveTo: to,
        closedAssignment: closed,
      },
    });
    return toAssignmentDto(created);
  });
}

/** Only assignments that have not started yet can be deleted; running ones are ended by a new assignment. */
export async function deleteAssignment(
  principal: Principal,
  employeeId: string,
  assignmentId: string,
): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const employee = await loadInScope(tx, principal, 'employees:manage', employeeId);
    await lockEmployee(tx, employee.id);
    const assignment = await tx.employeeShiftAssignment.findFirst({
      where: { id: assignmentId, employeeId: employee.id },
      include: assignmentInclude,
    });
    if (!assignment) throw new NotFoundError('Shift assignment not found');

    const timezone = zoneOf(
      employee.site?.timezone,
      await organizationTimezone(tx, principal.organizationId),
    );
    const today = localDateOf(clock.now(), timezone);
    if (dbDateToIso(assignment.effectiveFrom) <= today) {
      throw new ConflictError(
        'Only future-dated assignments can be deleted; end a current assignment by adding a new one',
      );
    }
    await tx.employeeShiftAssignment.delete({ where: { id: assignment.id } });
    await audit.record(tx, {
      action: 'employee.shift_assignment_deleted',
      entityType: 'employee',
      entityId: employee.id,
      metadata: { before: toAssignmentDto(assignment) },
    });
  });
}
