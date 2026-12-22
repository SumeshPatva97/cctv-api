import { z } from '../../common/validation';
import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { permissionSchema, permissionsRouter } from './permissions.routes';

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/permissions',
    operationId: 'listPermissions',
    tags: ['Roles'],
    summary: 'List the permission catalog (unpaginated)',
    auth: 'session',
    permission: 'roles:read',
    response: { status: 200, data: z.array(permissionSchema) },
  });
}

export const permissionsModule: ModuleDefinition = {
  name: 'permissions',
  basePath: '/permissions',
  router: permissionsRouter,
  registerOpenApi,
};
