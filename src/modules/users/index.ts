import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { usersRouter } from './users.routes';
import {
  createUserBodySchema,
  listUsersQuerySchema,
  resetPasswordBodySchema,
  updateUserBodySchema,
  userParamsSchema,
  userSchema,
} from './users.schema';

const tags = ['Users'];

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/users',
    operationId: 'listUsers',
    tags,
    summary: 'List users',
    auth: 'session',
    permission: 'users:read',
    request: { query: listUsersQuerySchema },
    response: { status: 200, list: userSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/users',
    operationId: 'createUser',
    tags,
    summary: 'Create a user (must change password at first sign-in)',
    description:
      'Role grants are limited by the caller’s own permissions: granting a role that contains a ' +
      'permission the caller does not hold organization-wide is `403 FORBIDDEN`.',
    auth: 'session',
    permission: 'users:manage',
    request: { body: createUserBodySchema },
    response: { status: 201, data: userSchema },
    errors: ['CONFLICT', 'UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/users/{userId}',
    operationId: 'getUser',
    tags,
    summary: 'Get a user',
    auth: 'session',
    permission: 'users:read',
    request: { params: userParamsSchema },
    response: { status: 200, data: userSchema },
  });
  registerApiPath(registry, {
    method: 'patch',
    path: '/users/{userId}',
    operationId: 'updateUser',
    tags,
    summary: 'Update a user, its status, role grants or employee link',
    description:
      'Disabling a user or changing role grants revokes every session of that user. A user cannot ' +
      'disable themselves, remove their own last SUPER_ADMIN grant, or leave the organization ' +
      'without an active super admin (`409 CONFLICT`).',
    auth: 'session',
    permission: 'users:manage',
    request: { params: userParamsSchema, body: updateUserBodySchema },
    response: { status: 200, data: userSchema },
    errors: ['CONFLICT', 'UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/users/{userId}/reset-password',
    operationId: 'resetUserPassword',
    tags,
    summary: 'Set a temporary password (forces a change, revokes sessions)',
    auth: 'session',
    permission: 'users:manage',
    request: { params: userParamsSchema, body: resetPasswordBodySchema },
    response: { status: 204 },
    errors: ['CONFLICT'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/users/{userId}/reset-mfa',
    operationId: 'resetUserMfa',
    tags,
    summary: 'Remove the MFA enrolment of a user',
    auth: 'session',
    permission: 'users:manage',
    request: { params: userParamsSchema },
    response: { status: 204 },
    errors: ['CONFLICT'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/users/{userId}/revoke-sessions',
    operationId: 'revokeUserSessions',
    tags,
    summary: 'Revoke every session of a user',
    auth: 'session',
    permission: 'users:manage',
    request: { params: userParamsSchema },
    response: { status: 204 },
  });
}

export const usersModule: ModuleDefinition = {
  name: 'users',
  basePath: '/users',
  router: usersRouter,
  registerOpenApi,
};
