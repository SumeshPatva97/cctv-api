import { OpenAPIRegistry, type RouteConfig } from '@asteasolutions/zod-to-openapi';
import { ERROR_CODES, type ErrorCode } from '../common/errors';
import type { AnyZodObject } from 'zod';
import { z, type ZodTypeAny } from '../common/validation/zod';

/**
 * OpenAPI building blocks. Each module exposes `registerOpenApi(registry)` in its `index.ts`
 * and describes its endpoints with `registerApiPath`:
 *
 *   registerApiPath(registry, {
 *     method: 'post', path: '/sites', tags: ['Sites'], summary: 'Create a site',
 *     auth: 'session', permission: 'sites:manage',
 *     request: { body: createSiteBodySchema },
 *     response: { status: 201, data: siteSchema },
 *     errors: ['CONFLICT'],
 *   });
 *
 * `npm run openapi:generate` writes openapi/openapi.yaml; a test fails when it is stale.
 */

export { OpenAPIRegistry };

export const errorResponseSchema = z
  .object({
    error: z.object({
      code: z.enum(Object.keys(ERROR_CODES) as [ErrorCode, ...ErrorCode[]]),
      message: z.string(),
      requestId: z.string().openapi({ example: 'req_5f2b6c0e9a1d4c3b8e7f6a5d' }),
      details: z.array(
        z.object({ path: z.string().optional(), message: z.string().optional() }).passthrough(),
      ),
    }),
  })
  .openapi('ErrorResponse');

export const paginationMetaSchema = z
  .object({
    page: z.number().int(),
    pageSize: z.number().int(),
    total: z.number().int(),
    totalPages: z.number().int(),
  })
  .openapi('PaginationMeta');

/** `{ data: T }` */
export const dataEnvelope = <T extends ZodTypeAny>(schema: T) => z.object({ data: schema });

/** `{ data: T[], meta }` */
export const listEnvelope = <T extends ZodTypeAny>(schema: T, meta: ZodTypeAny = paginationMetaSchema) =>
  z.object({ data: z.array(schema), meta });

export const API_BASE_PATH = '/api/v1';
const CSRF_HEADER_NAME = 'X-CSRF-Token';
const MUTATING = new Set(['post', 'put', 'patch', 'delete']);

export type ApiPathDefinition = {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Path relative to /api/v1 with OpenAPI params, e.g. `/sites/{siteId}`. Use `absolutePath` for non-API routes. */
  path: string;
  /** Mounted outside /api/v1 (health, internal). */
  absolutePath?: boolean;
  tags: string[];
  summary: string;
  /**
   * Stable, unique name of the operation (`listSites`, `checkIn`, …) — the key of the operation in
   * generated clients. Derived from method and path when omitted (`getCamerasByCameraIdHealth`).
   */
  operationId?: string;
  description?: string;
  /** `public` = no cookie; `session` = access cookie; `refresh` = refresh cookie. */
  auth: 'public' | 'session' | 'refresh';
  /** Permission key(s) required (any of). Documentation only — enforcement is in the router. */
  permission?: string | readonly string[];
  /** The Idempotency-Key header is required. */
  idempotent?: boolean;
  request?: { params?: ZodTypeAny; query?: ZodTypeAny; body?: ZodTypeAny };
  response:
    | { status: 200 | 201; data: ZodTypeAny; description?: string }
    | { status: 200; list: ZodTypeAny; meta?: ZodTypeAny; description?: string }
    | { status: 200 | 201 | 503; raw: ZodTypeAny; description?: string }
    | { status: 204; description?: string };
  /** Additional documented error codes beyond the automatic ones. */
  errors?: ErrorCode[];
  /** Further non-envelope answers, by status (e.g. the 503 body of the readiness probe). */
  otherResponses?: Record<number, { description: string; schema: ZodTypeAny }>;
};

const ERROR_DESCRIPTIONS: Partial<Record<number, string>> = {
  400: 'Validation failed',
  401: 'Not authenticated',
  403: 'Forbidden',
  404: 'Not found (or outside the caller’s tenant/scope)',
  409: 'Conflict',
  422: 'Unprocessable',
  423: 'Account locked',
  429: 'Rate limited',
  500: 'Unexpected error',
  501: 'Not implemented',
  503: 'Service unavailable',
};

/** `get` + `/cameras/{cameraId}/health` → `getCamerasByCameraIdHealth`. */
export function deriveOperationId(method: string, path: string): string {
  const pascal = (text: string) =>
    text
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join('');
  const segments = path
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      const parameter = /^\{(.+)\}$/.exec(segment);
      return parameter ? `By${pascal(parameter[1] ?? '')}` : pascal(segment);
    });
  return `${method.toLowerCase()}${segments.join('')}`;
}

export function registerApiPath(registry: OpenAPIRegistry, definition: ApiPathDefinition): void {
  const { method, request, response } = definition;
  const isMutation = MUTATING.has(method);
  const isApi = !definition.absolutePath;

  const codes = new Set<ErrorCode>(definition.errors ?? []);
  codes.add('INTERNAL_ERROR');
  if (request?.params || request?.query || request?.body) codes.add('VALIDATION_ERROR');
  if (request?.params) codes.add('NOT_FOUND');
  if (definition.auth === 'session') {
    codes.add('UNAUTHENTICATED');
    codes.add('SESSION_REVOKED');
  }
  if (definition.auth === 'refresh') {
    codes.add('UNAUTHENTICATED');
    codes.add('SESSION_REVOKED');
  }
  if (definition.permission) codes.add('FORBIDDEN');
  if (isMutation && isApi) codes.add('CSRF_FAILED');
  if (definition.idempotent) {
    codes.add('IDEMPOTENCY_KEY_REQUIRED');
    codes.add('IDEMPOTENCY_KEY_REUSED');
    codes.add('IDEMPOTENCY_IN_PROGRESS');
  }

  const byStatus = new Map<number, ErrorCode[]>();
  for (const code of [...codes].sort()) {
    const status = ERROR_CODES[code];
    byStatus.set(status, [...(byStatus.get(status) ?? []), code]);
  }

  const responses: RouteConfig['responses'] = {};
  if (response.status === 204) {
    responses[204] = { description: response.description ?? 'No content' };
  } else {
    const schema =
      'data' in response
        ? dataEnvelope(response.data)
        : 'list' in response
          ? listEnvelope(response.list, response.meta)
          : response.raw;
    responses[response.status] = {
      description: response.description ?? 'Success',
      content: { 'application/json': { schema } },
    };
  }
  for (const [status, statusCodes] of [...byStatus.entries()].sort(([a], [b]) => a - b)) {
    responses[status] = {
      description: `${ERROR_DESCRIPTIONS[status] ?? 'Error'} — ${statusCodes.map((c) => `\`${c}\``).join(', ')}`,
      content: { 'application/json': { schema: errorResponseSchema } },
    };
  }

  for (const [status, other] of Object.entries(definition.otherResponses ?? {})) {
    responses[Number(status)] = {
      description: other.description,
      content: { 'application/json': { schema: other.schema } },
    };
  }

  const headerShape: Record<string, ZodTypeAny> = {};
  if (isMutation && isApi) {
    headerShape[CSRF_HEADER_NAME] = z.string().openapi({ description: 'Must equal the `cctv_csrf` cookie' });
  }
  if (definition.idempotent) {
    headerShape['Idempotency-Key'] = z
      .string()
      .min(8)
      .max(128)
      .openapi({ description: 'Unique key per logical operation (UUID recommended)' });
  }

  const permissions =
    definition.permission === undefined
      ? []
      : typeof definition.permission === 'string'
        ? [definition.permission]
        : [...definition.permission];
  const descriptionParts = [
    definition.description,
    permissions.length > 0 ? `**Permission:** ${permissions.map((p) => `\`${p}\``).join(' or ')}` : undefined,
  ].filter((part): part is string => Boolean(part));

  const routeRequest: NonNullable<RouteConfig['request']> = {};
  if (request?.params) routeRequest.params = request.params as AnyZodObject;
  if (request?.query) routeRequest.query = request.query as AnyZodObject;
  if (Object.keys(headerShape).length > 0) routeRequest.headers = z.object(headerShape);
  if (request?.body) {
    routeRequest.body = { required: true, content: { 'application/json': { schema: request.body } } };
  }

  registry.registerPath({
    method,
    path: isApi ? `${API_BASE_PATH}${definition.path}` : definition.path,
    tags: definition.tags,
    summary: definition.summary,
    operationId: definition.operationId ?? deriveOperationId(method, definition.path),
    ...(descriptionParts.length > 0 ? { description: descriptionParts.join('\n\n') } : {}),
    security:
      definition.auth === 'session'
        ? [{ accessCookie: [] }]
        : definition.auth === 'refresh'
          ? [{ refreshCookie: [] }]
          : [],
    request: routeRequest,
    responses,
  });
}

/** New registry pre-loaded with the shared components and security schemes. */
export function createRegistry(): OpenAPIRegistry {
  const registry = new OpenAPIRegistry();
  registry.register('ErrorResponse', errorResponseSchema);
  registry.register('PaginationMeta', paginationMetaSchema);
  registry.registerComponent('securitySchemes', 'accessCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: 'cctv_at',
    description: 'HttpOnly access JWT cookie (15 min) set by /auth/login and /auth/refresh',
  });
  registry.registerComponent('securitySchemes', 'refreshCookie', {
    type: 'apiKey',
    in: 'cookie',
    name: 'cctv_rt',
    description: 'HttpOnly opaque refresh token cookie (7 days, Path=/api/v1/auth), rotated on every refresh',
  });
  return registry;
}
