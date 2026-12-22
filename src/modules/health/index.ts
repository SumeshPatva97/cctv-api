import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import {
  healthRouter,
  liveResponseSchema,
  readyResponseSchema,
  unavailableResponseSchema,
} from './health.routes';

const tags = ['Health'];

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/health/live',
    operationId: 'getHealthLive',
    absolutePath: true,
    tags,
    summary: 'Liveness probe',
    auth: 'public',
    response: { status: 200, raw: liveResponseSchema },
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/health/ready',
    operationId: 'getHealthReady',
    absolutePath: true,
    tags,
    summary: 'Readiness probe',
    description:
      'Returns 503 only when the database is down. Redis and streaming problems are reported in ' +
      '`checks` but never fail readiness.',
    auth: 'public',
    response: { status: 200, raw: readyResponseSchema },
    otherResponses: {
      503: { description: 'The database is unreachable', schema: unavailableResponseSchema },
    },
  });
}

export const healthModule: ModuleDefinition = {
  name: 'health',
  mount: 'root',
  basePath: '/health',
  router: healthRouter,
  registerOpenApi,
};
