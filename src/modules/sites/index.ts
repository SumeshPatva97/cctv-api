import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { sitesRouter } from './sites.routes';
import {
  createSiteBodySchema,
  listSitesQuerySchema,
  siteParamsSchema,
  siteSchema,
  updateSiteBodySchema,
} from './sites.schema';

const tags = ['Sites'];
const readPermissions = ['sites:read', 'cameras:read', 'employees:read', 'users:read'];

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/sites',
    operationId: 'listSites',
    tags,
    summary: 'List sites',
    description:
      'Also readable with `cameras:read` / `employees:read` / `users:read` (pickers). Callers whose grants are all ' +
      'limited to sites only see those sites.',
    auth: 'session',
    permission: readPermissions,
    request: { query: listSitesQuerySchema },
    response: { status: 200, list: siteSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/sites',
    operationId: 'createSite',
    tags,
    summary: 'Create a site',
    auth: 'session',
    permission: 'sites:manage',
    request: { body: createSiteBodySchema },
    response: { status: 201, data: siteSchema },
    errors: ['CONFLICT'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/sites/{siteId}',
    operationId: 'getSite',
    tags,
    summary: 'Get a site',
    auth: 'session',
    permission: readPermissions,
    request: { params: siteParamsSchema },
    response: { status: 200, data: siteSchema },
  });
  registerApiPath(registry, {
    method: 'patch',
    path: '/sites/{siteId}',
    operationId: 'updateSite',
    tags,
    summary: 'Update or archive a site',
    auth: 'session',
    permission: 'sites:manage',
    request: { params: siteParamsSchema, body: updateSiteBodySchema },
    response: { status: 200, data: siteSchema },
    errors: ['CONFLICT'],
  });
}

export const sitesModule: ModuleDefinition = {
  name: 'sites',
  basePath: '/sites',
  router: sitesRouter,
  registerOpenApi,
};
