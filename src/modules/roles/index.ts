import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { rolesRouter } from './roles.routes';
import {
  createRoleBodySchema,
  listRolesQuerySchema,
  roleParamsSchema,
  roleSchema,
  updateRoleBodySchema,
} from './roles.schema';

const tags = ['Roles'];

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/roles',
    operationId: 'listRoles',
    tags,
    summary: 'List roles',
    description: 'Also allowed with `users:read` (role picker of the user form).',
    auth: 'session',
    permission: ['roles:read', 'users:read'],
    request: { query: listRolesQuerySchema },
    response: { status: 200, list: roleSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/roles',
    operationId: 'createRole',
    tags,
    summary: 'Create a custom role',
    description: 'A role may only contain permissions the caller holds organization-wide (`403` otherwise).',
    auth: 'session',
    permission: 'roles:manage',
    request: { body: createRoleBodySchema },
    response: { status: 201, data: roleSchema },
    errors: ['CONFLICT'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/roles/{roleId}',
    operationId: 'getRole',
    tags,
    summary: 'Get a role',
    auth: 'session',
    permission: 'roles:read',
    request: { params: roleParamsSchema },
    response: { status: 200, data: roleSchema },
  });
  registerApiPath(registry, {
    method: 'patch',
    path: '/roles/{roleId}',
    operationId: 'updateRole',
    tags,
    summary: 'Update a custom role (system roles: 409)',
    auth: 'session',
    permission: 'roles:manage',
    request: { params: roleParamsSchema, body: updateRoleBodySchema },
    response: { status: 200, data: roleSchema },
    errors: ['CONFLICT'],
  });
  registerApiPath(registry, {
    method: 'delete',
    path: '/roles/{roleId}',
    operationId: 'deleteRole',
    tags,
    summary: 'Delete a custom role (system roles or roles with users: 409)',
    auth: 'session',
    permission: 'roles:manage',
    request: { params: roleParamsSchema },
    response: { status: 204 },
    errors: ['CONFLICT'],
  });
}

export const rolesModule: ModuleDefinition = {
  name: 'roles',
  basePath: '/roles',
  router: rolesRouter,
  registerOpenApi,
};
