import type { Prisma } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import { DATA_SCOPED_PERMISSIONS } from '../../common/auth/permissions';
import type { Principal } from '../../common/auth/principal';
import { isUniqueViolation, prisma, type DbClient } from '../../common/db/prisma';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnprocessableError,
  type ErrorDetail,
} from '../../common/errors';
import { paginated, toSkipTake, type PaginatedResponse } from '../../common/validation';
import type {
  CreateDepartmentBody,
  DepartmentDto,
  ListDepartmentsQuery,
  UpdateDepartmentBody,
} from './departments.schema';

const include = {
  manager: { select: { id: true, firstName: true, lastName: true } },
  _count: { select: { employees: { where: { status: 'ACTIVE' } } } },
} satisfies Prisma.DepartmentInclude;

type DepartmentRecord = Prisma.DepartmentGetPayload<{ include: typeof include }>;

export function toDepartmentDto(department: DepartmentRecord): DepartmentDto {
  return {
    id: department.id,
    name: department.name,
    description: department.description,
    siteId: department.siteId,
    managerEmployeeId: department.managerEmployeeId,
    manager: department.manager,
    employeeCount: department._count.employees,
    status: department.status,
    createdAt: department.createdAt.toISOString(),
    updatedAt: department.updatedAt.toISOString(),
  };
}

const auditView = (department: DepartmentRecord) => ({
  name: department.name,
  description: department.description,
  siteId: department.siteId,
  managerEmployeeId: department.managerEmployeeId,
  status: department.status,
});

const nameConflict = () =>
  new ConflictError('A department with this name already exists', [
    { path: 'name', message: 'Must be unique' },
  ]);

/** Body references must exist inside the caller's organization (422 otherwise). */
async function assertReferences(
  db: DbClient,
  organizationId: string,
  refs: { siteId?: string | null; managerEmployeeId?: string | null },
): Promise<void> {
  const details: ErrorDetail[] = [];
  if (refs.siteId) {
    const site = await db.site.findFirst({
      where: { id: refs.siteId, organizationId },
      select: { id: true },
    });
    if (!site) details.push({ path: 'siteId', message: 'Site not found' });
  }
  if (refs.managerEmployeeId) {
    const manager = await db.employee.findFirst({
      where: { id: refs.managerEmployeeId, organizationId },
      select: { id: true },
    });
    if (!manager) details.push({ path: 'managerEmployeeId', message: 'Employee not found' });
  }
  if (details.length > 0) throw new UnprocessableError('One or more references are invalid', details);
}

/**
 * TEAM scope includes the members of departments the caller manages, so choosing a department's
 * manager is a way to widen one's own scope. A caller may appoint their own employee record only
 * when that gives them nothing new: every data permission they hold at TEAM scope is also held
 * through an organization-wide ORGANIZATION-scope grant.
 */
function assertNoSelfAppointment(principal: Principal, managerEmployeeId: string | null | undefined): void {
  if (!managerEmployeeId || managerEmployeeId !== principal.employeeId) return;
  const everywhere = new Set(
    principal.grants
      .filter((grant) => grant.dataScope === 'ORGANIZATION' && grant.siteId === null)
      .flatMap((grant) => grant.permissions),
  );
  const widens = principal.grants
    .filter((grant) => grant.dataScope === 'TEAM')
    .some((grant) =>
      grant.permissions.some((key) => DATA_SCOPED_PERMISSIONS.has(key) && !everywhere.has(key)),
    );
  if (widens) {
    throw new ForbiddenError(
      'You cannot appoint yourself as the manager of a department; ask another administrator',
    );
  }
}

export async function listDepartments(
  principal: Principal,
  query: ListDepartmentsQuery,
): Promise<PaginatedResponse<DepartmentDto>> {
  const where: Prisma.DepartmentWhereInput = {
    organizationId: principal.organizationId,
    ...(query.status ? { status: query.status } : {}),
    ...(query.siteId ? { siteId: query.siteId } : {}),
    ...(query.q
      ? {
          OR: [
            { name: { contains: query.q, mode: 'insensitive' } },
            { description: { contains: query.q, mode: 'insensitive' } },
          ],
        }
      : {}),
  };
  const [departments, total] = await Promise.all([
    prisma.department.findMany({
      where,
      include,
      orderBy: [{ [query.sort.field]: query.sort.direction }, { id: 'asc' }],
      ...toSkipTake(query),
    }),
    prisma.department.count({ where }),
  ]);
  return paginated(departments.map(toDepartmentDto), { page: query.page, pageSize: query.pageSize, total });
}

async function load(db: DbClient, principal: Principal, departmentId: string): Promise<DepartmentRecord> {
  const department = await db.department.findFirst({
    where: { id: departmentId, organizationId: principal.organizationId },
    include,
  });
  if (!department) throw new NotFoundError('Department not found');
  return department;
}

export async function getDepartment(principal: Principal, departmentId: string): Promise<DepartmentDto> {
  return toDepartmentDto(await load(prisma, principal, departmentId));
}

export async function createDepartment(
  principal: Principal,
  body: CreateDepartmentBody,
): Promise<DepartmentDto> {
  assertNoSelfAppointment(principal, body.managerEmployeeId);
  await assertReferences(prisma, principal.organizationId, body);
  try {
    return await prisma.$transaction(async (tx) => {
      const created = await tx.department.create({
        data: {
          organizationId: principal.organizationId,
          name: body.name,
          description: body.description ?? null,
          siteId: body.siteId ?? null,
          managerEmployeeId: body.managerEmployeeId ?? null,
        },
        select: { id: true },
      });
      const department = await load(tx, principal, created.id);
      await audit.record(tx, {
        action: 'department.created',
        entityType: 'department',
        entityId: department.id,
        metadata: { after: auditView(department) },
      });
      return toDepartmentDto(department);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameConflict();
    throw error;
  }
}

const activeEmployeesConflict = () =>
  new ConflictError('This department still has active employees; move them before archiving it');

export async function updateDepartment(
  principal: Principal,
  departmentId: string,
  body: UpdateDepartmentBody,
): Promise<DepartmentDto> {
  try {
    return await prisma.$transaction(async (tx) => {
      const before = await load(tx, principal, departmentId);
      await assertReferences(tx, principal.organizationId, body);
      if (body.managerEmployeeId !== before.managerEmployeeId) {
        assertNoSelfAppointment(principal, body.managerEmployeeId);
      }
      if (body.status === 'ARCHIVED' && before.status !== 'ARCHIVED' && before._count.employees > 0) {
        throw activeEmployeesConflict();
      }

      await tx.department.update({
        where: { id: before.id },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.siteId !== undefined ? { siteId: body.siteId } : {}),
          ...(body.managerEmployeeId !== undefined ? { managerEmployeeId: body.managerEmployeeId } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
        },
      });
      const after = await load(tx, principal, before.id);
      let action = 'department.updated';
      if (after.status !== before.status) {
        action = after.status === 'ARCHIVED' ? 'department.archived' : 'department.restored';
      }
      await audit.record(tx, {
        action,
        entityType: 'department',
        entityId: after.id,
        metadata: { before: auditView(before), after: auditView(after) },
      });
      return toDepartmentDto(after);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameConflict();
    throw error;
  }
}

/** DELETE archives; refused while active employees remain in the department. */
export async function archiveDepartment(principal: Principal, departmentId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const department = await load(tx, principal, departmentId);
    if (department.status === 'ARCHIVED') return;
    if (department._count.employees > 0) throw activeEmployeesConflict();
    await tx.department.update({ where: { id: department.id }, data: { status: 'ARCHIVED' } });
    await audit.record(tx, {
      action: 'department.archived',
      entityType: 'department',
      entityId: department.id,
      metadata: { before: auditView(department), after: { ...auditView(department), status: 'ARCHIVED' } },
    });
  });
}
