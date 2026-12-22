import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { dashboardRouter } from './dashboard.routes';
import { dashboardQuerySchema, dashboardSummarySchema } from './dashboard.schema';

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/dashboard/summary',
    operationId: 'getDashboardSummary',
    tags: ['Dashboard'],
    summary: 'Dashboard summary for a date',
    description:
      'Sections are filtered by the caller’s other permissions and data scope: `attendance`, `trend` and ' +
      '`exceptions` need `attendance:read`; `cameras` needs `cameras:read`; `pendingCorrections` needs ' +
      '`corrections:review`; `recentActivity` needs `audit:read`. A section the caller may not see is `null`.',
    auth: 'session',
    permission: 'dashboard:view',
    request: { query: dashboardQuerySchema },
    response: { status: 200, data: dashboardSummarySchema },
  });
}

export const dashboardModule: ModuleDefinition = {
  name: 'dashboard',
  basePath: '/dashboard',
  router: dashboardRouter,
  registerOpenApi,
};
