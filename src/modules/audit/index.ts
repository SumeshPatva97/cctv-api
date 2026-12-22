import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { auditRouter } from './audit.routes';
import { auditLogSchema, listAuditLogsQuerySchema } from './audit.schema';

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/audit-logs',
    operationId: 'listAuditLogs',
    tags: ['Audit'],
    summary: 'List audit log entries',
    description:
      '`from` / `to` accept a date (whole local day in the organization timezone) or an ISO 8601 timestamp.',
    auth: 'session',
    permission: 'audit:read',
    request: { query: listAuditLogsQuerySchema },
    response: { status: 200, list: auditLogSchema },
  });
}

export const auditModule: ModuleDefinition = {
  name: 'audit',
  basePath: '/audit-logs',
  router: auditRouter,
  registerOpenApi,
};
