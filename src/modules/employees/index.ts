import { z } from '../../common/validation';
import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { employeesRouter } from './employees.routes';
import {
  assignmentParamsSchema,
  createAssignmentBodySchema,
  createEmployeeBodySchema,
  employeeParamsSchema,
  employeeSchema,
  listEmployeesQuerySchema,
  shiftAssignmentSchema,
  updateEmployeeBodySchema,
} from './employees.schema';

const tags = ['Employees'];

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/employees',
    operationId: 'listEmployees',
    tags,
    summary: 'List employees within the caller’s data scope',
    auth: 'session',
    permission: 'employees:read',
    request: { query: listEmployeesQuerySchema },
    response: { status: 200, list: employeeSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/employees',
    operationId: 'createEmployee',
    tags,
    summary: 'Create an employee',
    description: 'The new employee must fall inside the caller’s `employees:manage` scope (403 otherwise).',
    auth: 'session',
    permission: 'employees:manage',
    request: { body: createEmployeeBodySchema },
    response: { status: 201, data: employeeSchema },
    errors: ['CONFLICT', 'UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/employees/me',
    operationId: 'getMyEmployee',
    tags,
    summary: 'The caller’s own employee record (404 when the login is not linked to one)',
    auth: 'session',
    response: { status: 200, data: employeeSchema },
    errors: ['NOT_FOUND'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/employees/{employeeId}',
    operationId: 'getEmployee',
    tags,
    summary: 'Get an employee (404 outside the caller’s scope)',
    auth: 'session',
    permission: 'employees:read',
    request: { params: employeeParamsSchema },
    response: { status: 200, data: employeeSchema },
  });
  registerApiPath(registry, {
    method: 'patch',
    path: '/employees/{employeeId}',
    operationId: 'updateEmployee',
    tags,
    summary: 'Update an employee, its status, or link/unlink its login',
    description: 'Employees are never deleted; set `status`. Nullable fields are cleared with `null`.',
    auth: 'session',
    permission: 'employees:manage',
    request: { params: employeeParamsSchema, body: updateEmployeeBodySchema },
    response: { status: 200, data: employeeSchema },
    errors: ['CONFLICT', 'UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/employees/{employeeId}/shift-assignments',
    operationId: 'listEmployeeShiftAssignments',
    tags,
    summary: 'List the shift assignments of an employee (unpaginated, newest first)',
    description: 'Requires `employees:read` in scope, or the employee is the caller.',
    auth: 'session',
    permission: 'employees:read',
    request: { params: employeeParamsSchema },
    response: { status: 200, data: z.array(shiftAssignmentSchema) },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/employees/{employeeId}/shift-assignments',
    operationId: 'createEmployeeShiftAssignment',
    tags,
    summary: 'Assign a shift from a date',
    description:
      'Closes the currently open-ended assignment the day before `effectiveFrom`. Any remaining overlap is `409 CONFLICT`.',
    auth: 'session',
    permission: 'employees:manage',
    request: { params: employeeParamsSchema, body: createAssignmentBodySchema },
    response: { status: 201, data: shiftAssignmentSchema },
    errors: ['CONFLICT', 'UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'delete',
    path: '/employees/{employeeId}/shift-assignments/{assignmentId}',
    operationId: 'deleteEmployeeShiftAssignment',
    tags,
    summary: 'Delete a future-dated assignment (409 when it has already started)',
    auth: 'session',
    permission: 'employees:manage',
    request: { params: assignmentParamsSchema },
    response: { status: 204 },
    errors: ['CONFLICT'],
  });
}

export const employeesModule: ModuleDefinition = {
  name: 'employees',
  basePath: '/employees',
  router: employeesRouter,
  registerOpenApi,
};
