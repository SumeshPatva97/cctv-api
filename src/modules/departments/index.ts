import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { departmentsRouter } from './departments.routes';
import {
  createDepartmentBodySchema,
  departmentParamsSchema,
  departmentSchema,
  listDepartmentsQuerySchema,
  updateDepartmentBodySchema,
} from './departments.schema';

const tags = ['Departments'];
const read = ['departments:read', 'employees:read'];

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/departments',
    operationId: 'listDepartments',
    tags,
    summary: 'List departments',
    description: 'Also readable with `employees:read` (department picker).',
    auth: 'session',
    permission: read,
    request: { query: listDepartmentsQuerySchema },
    response: { status: 200, list: departmentSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/departments',
    operationId: 'createDepartment',
    tags,
    summary: 'Create a department',
    auth: 'session',
    permission: 'departments:manage',
    request: { body: createDepartmentBodySchema },
    response: { status: 201, data: departmentSchema },
    errors: ['CONFLICT', 'UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/departments/{departmentId}',
    operationId: 'getDepartment',
    tags,
    summary: 'Get a department',
    auth: 'session',
    permission: read,
    request: { params: departmentParamsSchema },
    response: { status: 200, data: departmentSchema },
  });
  registerApiPath(registry, {
    method: 'patch',
    path: '/departments/{departmentId}',
    operationId: 'updateDepartment',
    tags,
    summary: 'Update, archive or restore a department',
    description:
      '`status: "ACTIVE"` restores an archived department. Nullable fields are cleared with `null`.',
    auth: 'session',
    permission: 'departments:manage',
    request: { params: departmentParamsSchema, body: updateDepartmentBodySchema },
    response: { status: 200, data: departmentSchema },
    errors: ['CONFLICT', 'UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'delete',
    path: '/departments/{departmentId}',
    operationId: 'archiveDepartment',
    tags,
    summary: 'Archive a department (409 while active employees remain)',
    auth: 'session',
    permission: 'departments:manage',
    request: { params: departmentParamsSchema },
    response: { status: 204 },
    errors: ['CONFLICT'],
  });
}

export const departmentsModule: ModuleDefinition = {
  name: 'departments',
  basePath: '/departments',
  router: departmentsRouter,
  registerOpenApi,
};
