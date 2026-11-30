import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { healthRouter, liveResponseSchema, readyResponseSchema } from './health.routes';

const tags = ['Health'];

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/health/live',
    absolutePath: true,
    tags,
    summary: 'Liveness probe',
    auth: 'public',
    response: { status: 200, raw: liveResponseSchema },
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/health/ready',
    absolutePath: true,
    tags,
    summary: 'Readiness probe',
    description:
      'Returns 503 (same body shape, `status: "unavailable"`) only when the database is down. ' +
      'Redis and streaming problems are reported in `checks` but never fail readiness.',
    auth: 'public',
    response: { status: 200, raw: readyResponseSchema },
  });
}

export const healthModule: ModuleDefinition = {
  name: 'health',
  mount: 'root',
  basePath: '/health',
  router: healthRouter,
  registerOpenApi,
};
