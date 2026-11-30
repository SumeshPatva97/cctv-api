import { Router } from 'express';
import { getPrincipal, requireAuth, requirePermission } from '../../common/auth/middleware';
import { single, validate, validatedBody, validatedParams, validatedQuery } from '../../common/validation';
import {
  assignmentParamsSchema,
  createAssignmentBodySchema,
  createEmployeeBodySchema,
  employeeParamsSchema,
  listEmployeesQuerySchema,
  updateEmployeeBodySchema,
  type AssignmentParams,
  type CreateAssignmentBody,
  type CreateEmployeeBody,
  type EmployeeParams,
  type ListEmployeesQuery,
  type UpdateEmployeeBody,
} from './employees.schema';
import * as service from './employees.service';

/**
 * /api/v1/employees — workforce records. The permission middleware is only the coarse gate;
 * the service scopes every query with `employeeScopeWhere` (out-of-scope ids answer 404).
 */
export const employeesRouter = Router();

const canRead = requirePermission('employees:read');
const canManage = requirePermission('employees:manage');

employeesRouter.get(
  '/',
  requireAuth,
  canRead,
  validate({ query: listEmployeesQuerySchema }),
  async (req, res) => {
    res.json(await service.listEmployees(getPrincipal(req), validatedQuery<ListEmployeesQuery>(req)));
  },
);

employeesRouter.post(
  '/',
  requireAuth,
  canManage,
  validate({ body: createEmployeeBodySchema }),
  async (req, res) => {
    const employee = await service.createEmployee(getPrincipal(req), validatedBody<CreateEmployeeBody>(req));
    res.status(201).json(single(employee));
  },
);

// Must be registered before "/:employeeId".
employeesRouter.get('/me', requireAuth, async (req, res) => {
  res.json(single(await service.getOwnEmployee(getPrincipal(req))));
});

employeesRouter.get(
  '/:employeeId',
  requireAuth,
  canRead,
  validate({ params: employeeParamsSchema }),
  async (req, res) => {
    const { employeeId } = validatedParams<EmployeeParams>(req);
    res.json(single(await service.getEmployee(getPrincipal(req), employeeId)));
  },
);

employeesRouter.patch(
  '/:employeeId',
  requireAuth,
  canManage,
  validate({ params: employeeParamsSchema, body: updateEmployeeBodySchema }),
  async (req, res) => {
    const employee = await service.updateEmployee(
      getPrincipal(req),
      validatedParams<EmployeeParams>(req).employeeId,
      validatedBody<UpdateEmployeeBody>(req),
    );
    res.json(single(employee));
  },
);

// Own assignments are readable without `employees:read`; the service decides.
employeesRouter.get(
  '/:employeeId/shift-assignments',
  requireAuth,
  validate({ params: employeeParamsSchema }),
  async (req, res) => {
    const { employeeId } = validatedParams<EmployeeParams>(req);
    res.json(single(await service.listAssignments(getPrincipal(req), employeeId)));
  },
);

employeesRouter.post(
  '/:employeeId/shift-assignments',
  requireAuth,
  canManage,
  validate({ params: employeeParamsSchema, body: createAssignmentBodySchema }),
  async (req, res) => {
    const assignment = await service.createAssignment(
      getPrincipal(req),
      validatedParams<EmployeeParams>(req).employeeId,
      validatedBody<CreateAssignmentBody>(req),
    );
    res.status(201).json(single(assignment));
  },
);

employeesRouter.delete(
  '/:employeeId/shift-assignments/:assignmentId',
  requireAuth,
  canManage,
  validate({ params: assignmentParamsSchema }),
  async (req, res) => {
    const { employeeId, assignmentId } = validatedParams<AssignmentParams>(req);
    await service.deleteAssignment(getPrincipal(req), employeeId, assignmentId);
    res.status(204).end();
  },
);
