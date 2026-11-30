import { Router } from 'express';
import { getPrincipal, requireAuth, requirePermission } from '../../common/auth/middleware';
import type { PermissionKey } from '../../common/auth/permissions';
import { single, validate, validatedBody, validatedParams, validatedQuery } from '../../common/validation';
import {
  createDepartmentBodySchema,
  departmentParamsSchema,
  listDepartmentsQuerySchema,
  updateDepartmentBodySchema,
  type CreateDepartmentBody,
  type DepartmentParams,
  type ListDepartmentsQuery,
  type UpdateDepartmentBody,
} from './departments.schema';
import * as service from './departments.service';

/** /api/v1/departments */
export const departmentsRouter = Router();

/** Departments are reference data for the employee screens, hence also `employees:read`. */
export const DEPARTMENT_READ_PERMISSIONS: readonly PermissionKey[] = ['departments:read', 'employees:read'];
const canRead = requirePermission(DEPARTMENT_READ_PERMISSIONS);
const canManage = requirePermission('departments:manage', { organizationWide: true });

departmentsRouter.get(
  '/',
  requireAuth,
  canRead,
  validate({ query: listDepartmentsQuerySchema }),
  async (req, res) => {
    res.json(await service.listDepartments(getPrincipal(req), validatedQuery<ListDepartmentsQuery>(req)));
  },
);

departmentsRouter.post(
  '/',
  requireAuth,
  canManage,
  validate({ body: createDepartmentBodySchema }),
  async (req, res) => {
    const department = await service.createDepartment(
      getPrincipal(req),
      validatedBody<CreateDepartmentBody>(req),
    );
    res.status(201).json(single(department));
  },
);

departmentsRouter.get(
  '/:departmentId',
  requireAuth,
  canRead,
  validate({ params: departmentParamsSchema }),
  async (req, res) => {
    const { departmentId } = validatedParams<DepartmentParams>(req);
    res.json(single(await service.getDepartment(getPrincipal(req), departmentId)));
  },
);

departmentsRouter.patch(
  '/:departmentId',
  requireAuth,
  canManage,
  validate({ params: departmentParamsSchema, body: updateDepartmentBodySchema }),
  async (req, res) => {
    const department = await service.updateDepartment(
      getPrincipal(req),
      validatedParams<DepartmentParams>(req).departmentId,
      validatedBody<UpdateDepartmentBody>(req),
    );
    res.json(single(department));
  },
);

departmentsRouter.delete(
  '/:departmentId',
  requireAuth,
  canManage,
  validate({ params: departmentParamsSchema }),
  async (req, res) => {
    await service.archiveDepartment(getPrincipal(req), validatedParams<DepartmentParams>(req).departmentId);
    res.status(204).end();
  },
);
