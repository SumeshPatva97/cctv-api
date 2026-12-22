import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { organizationRouter } from './organization.routes';
import { organizationSchema, updateOrganizationBodySchema } from './organization.schema';

const tags = ['Organization'];

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/organization',
    operationId: 'getOrganization',
    tags,
    summary: 'Get the organization and its settings',
    auth: 'session',
    permission: 'settings:read',
    response: { status: 200, data: organizationSchema },
  });
  registerApiPath(registry, {
    method: 'patch',
    path: '/organization',
    operationId: 'updateOrganization',
    tags,
    summary: 'Update the organization name, timezone or settings (partial)',
    auth: 'session',
    permission: 'settings:manage',
    request: { body: updateOrganizationBodySchema },
    response: { status: 200, data: organizationSchema },
  });
}

export const organizationModule: ModuleDefinition = {
  name: 'organization',
  basePath: '/organization',
  router: organizationRouter,
  registerOpenApi,
};
