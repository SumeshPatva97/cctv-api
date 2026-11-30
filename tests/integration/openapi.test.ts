import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { OPENAPI_FILE, buildOpenApiDocument, renderOpenApiYaml } from '../../src/openapi/document';

const committedPath = path.resolve(__dirname, '..', '..', OPENAPI_FILE);
const readCommitted = () => readFileSync(committedPath, 'utf8').replace(/\r\n/g, '\n');

describe('openapi/openapi.yaml', () => {
  it('is up to date with the code (run `npm run openapi:generate` and commit when this fails)', () => {
    expect(readCommitted()).toBe(renderOpenApiYaml());
  });

  it('is a valid-looking OpenAPI 3 document with the shared components', () => {
    const document = parse(readCommitted()) as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
      components: { schemas: Record<string, unknown>; securitySchemes: Record<string, unknown> };
    };
    expect(document.openapi).toBe('3.0.3');
    expect(Object.keys(document.components.securitySchemes).sort()).toEqual([
      'accessCookie',
      'refreshCookie',
    ]);
    for (const schema of [
      'ErrorResponse',
      'PaginationMeta',
      'Me',
      'User',
      'Role',
      'Site',
      'Organization',
      'AuditLog',
      'Permission',
    ]) {
      expect(document.components.schemas, schema).toHaveProperty(schema);
    }
  });

  it('documents every Phase A endpoint of the contract', () => {
    const document = buildOpenApiDocument();
    const operations = Object.entries(document.paths ?? {}).flatMap(([route, item]) =>
      Object.keys(item as object)
        .filter((method) => ['get', 'post', 'put', 'patch', 'delete'].includes(method))
        .map((method) => `${method.toUpperCase()} ${route}`),
    );
    expect(operations.sort()).toEqual(
      [
        'GET /health/live',
        'GET /health/ready',
        'GET /api/v1/auth/csrf',
        'POST /api/v1/auth/login',
        'POST /api/v1/auth/mfa/verify',
        'POST /api/v1/auth/refresh',
        'POST /api/v1/auth/logout',
        'GET /api/v1/auth/me',
        'POST /api/v1/auth/change-password',
        'POST /api/v1/auth/mfa/setup',
        'POST /api/v1/auth/mfa/enable',
        'POST /api/v1/auth/mfa/disable',
        'GET /api/v1/organization',
        'PATCH /api/v1/organization',
        'GET /api/v1/sites',
        'POST /api/v1/sites',
        'GET /api/v1/sites/{siteId}',
        'PATCH /api/v1/sites/{siteId}',
        'GET /api/v1/users',
        'POST /api/v1/users',
        'GET /api/v1/users/{userId}',
        'PATCH /api/v1/users/{userId}',
        'POST /api/v1/users/{userId}/reset-password',
        'POST /api/v1/users/{userId}/reset-mfa',
        'POST /api/v1/users/{userId}/revoke-sessions',
        'GET /api/v1/roles',
        'POST /api/v1/roles',
        'GET /api/v1/roles/{roleId}',
        'PATCH /api/v1/roles/{roleId}',
        'DELETE /api/v1/roles/{roleId}',
        'GET /api/v1/permissions',
        'GET /api/v1/audit-logs',
      ].sort(),
    );
  });

  it('every mutation documents the CSRF header and every operation the error envelope', () => {
    const document = buildOpenApiDocument();
    for (const [route, item] of Object.entries(document.paths ?? {})) {
      for (const [method, operation] of Object.entries(item as Record<string, unknown>)) {
        const op = operation as {
          parameters?: Array<{ name: string; in: string; required?: boolean }>;
          responses: Record<string, { content?: Record<string, { schema: { $ref?: string } }> }>;
        };
        const label = `${method.toUpperCase()} ${route}`;
        if (['post', 'put', 'patch', 'delete'].includes(method) && route.startsWith('/api/v1')) {
          expect(
            op.parameters?.some((p) => p.name === 'X-CSRF-Token' && p.in === 'header' && p.required),
            label,
          ).toBe(true);
        }
        expect(op.responses['500']?.content?.['application/json']?.schema.$ref, label).toBe(
          '#/components/schemas/ErrorResponse',
        );
      }
    }
  });

  it('generation is deterministic', () => {
    expect(renderOpenApiYaml()).toBe(renderOpenApiYaml());
  });
});
