import { Router } from 'express';
import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { requireAuth, requirePermission } from '../../src/common/auth/middleware';
import { ERROR_CODES } from '../../src/common/errors';
import { runMaintenance } from '../../src/jobs/maintenance';
import { modules } from '../../src/modules';
import { ApiClient, app, loginAs, type ErrorBody } from '../helpers/api';
import { prisma } from '../helpers/db';
import { createOrganization, createUserWithRole } from '../helpers/factories';

const REQUEST_ID = /^req_[0-9a-f]{24}$/;

function expectEnvelope(response: supertest.Response, status: number, code: string): ErrorBody['error'] {
  expect(response.status).toBe(status);
  expect(response.headers['content-type']).toMatch(/application\/json/);
  const body = response.body as ErrorBody;
  expect(Object.keys(body)).toEqual(['error']);
  expect(Object.keys(body.error).sort()).toEqual(['code', 'details', 'message', 'requestId']);
  expect(body.error.code).toBe(code);
  expect(typeof body.error.message).toBe('string');
  expect(Array.isArray(body.error.details)).toBe(true);
  expect(body.error.requestId).toMatch(REQUEST_ID);
  expect(response.headers['x-request-id']).toBe(body.error.requestId);
  return body.error;
}

describe('health', () => {
  it('GET /health/live → 200 { status: "ok" }', async () => {
    const response = await supertest(app).get('/health/live').expect(200);
    expect(response.body).toEqual({ status: 'ok' });
    expect(response.headers['x-request-id']).toMatch(REQUEST_ID);
  });

  it('GET /health/ready → 200 with database ok, redis and streaming disabled', async () => {
    const response = await supertest(app).get('/health/ready').expect(200);
    expect(response.body).toEqual({
      status: 'ok',
      checks: { database: 'ok', redis: 'disabled', streaming: 'disabled' },
    });
  });

  it('is not served under /api/v1 and needs no session or CSRF token', async () => {
    await supertest(app).get('/api/v1/health/live').expect(404);
    await supertest(app).get('/health/live').set('Origin', 'https://monitoring.example').expect(200);
  });
});

describe('error envelope', () => {
  it('unknown routes → 404 NOT_FOUND', async () => {
    expectEnvelope(await supertest(app).get('/nope'), 404, 'NOT_FOUND');
    expectEnvelope(await supertest(app).get('/api/v1/nope'), 404, 'NOT_FOUND');
    expectEnvelope(await supertest(app).get('/api/v2/sites'), 404, 'NOT_FOUND');
  });

  it('malformed JSON → 400 VALIDATION_ERROR (no parser internals)', async () => {
    const client = new ApiClient();
    await client.fetchCsrf();
    const response = await client
      .request('post', '/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": "a@b.test", ');
    const error = expectEnvelope(response, 400, 'VALIDATION_ERROR');
    expect(error.details).toEqual([{ path: '', message: 'Request body is not valid JSON' }]);
    expect(JSON.stringify(response.body)).not.toMatch(/SyntaxError|position|at JSON/);
  });

  it('oversized bodies are rejected before reaching a handler', async () => {
    const client = new ApiClient();
    await client.fetchCsrf();
    const response = await client.post('/api/v1/auth/login', {
      email: 'a@b.test',
      password: 'x'.repeat(200_000),
    });
    expectEnvelope(response, 400, 'VALIDATION_ERROR');
  });

  it('validation errors list every failing field as { path, message }', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    const response = await client.post('/api/v1/users', {
      email: 'nope',
      fullName: '',
      password: 'x',
      roles: 'all',
    });
    const error = expectEnvelope(response, 400, 'VALIDATION_ERROR');
    expect(error.message).toBe('Request validation failed');
    expect(error.details.map((detail) => detail.path).sort()).toEqual([
      'email',
      'fullName',
      'password',
      'roles',
    ]);
    for (const detail of error.details) {
      expect(Object.keys(detail).sort()).toEqual(['message', 'path']);
    }
  });

  it('unexpected errors → 500 INTERNAL_ERROR without leaking stack traces, SQL or messages', async () => {
    const router = Router();
    router.get('/boom', () => {
      throw new Error('secret internal detail: SELECT * FROM users WHERE password_hash = …');
    });
    router.get('/boom-async', async () => {
      await Promise.reject(new TypeError("Cannot read properties of undefined (reading 'tenant')"));
    });
    router.get('/boom-db', async () => {
      await prisma.$queryRawUnsafe('SELECT * FROM table_that_does_not_exist');
    });
    const testApp = createApp({ modules: [...modules, { name: 'boom', basePath: '/boom-test', router }] });

    for (const path of ['/boom', '/boom-async', '/boom-db']) {
      const response = await supertest(testApp).get(`/api/v1/boom-test${path}`);
      const error = expectEnvelope(response, 500, 'INTERNAL_ERROR');
      expect(error.message).toBe('An unexpected error occurred');
      expect(error.details).toEqual([]);
      expect(response.text).not.toMatch(
        /secret internal|SELECT|password_hash|tenant|table_that_does_not_exist|at .*\.ts|prisma/i,
      );
    }
  });

  it('unhandled unique violations surface as 409 CONFLICT naming the field, not as SQL errors', async () => {
    const router = Router();
    router.post('/duplicate-site', requireAuth, async (req, res) => {
      const organizationId = req.principal!.organizationId;
      await prisma.site.create({ data: { organizationId, name: 'Twice' } });
      await prisma.site.create({ data: { organizationId, name: 'Twice' } });
      res.status(201).end();
    });
    const testApp = createApp({ modules: [...modules, { name: 'dup', basePath: '/dup-test', router }] });
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'EMPLOYEE'), testApp);

    const error = expectEnvelope(await client.post('/api/v1/dup-test/duplicate-site'), 409, 'CONFLICT');
    expect(error.details).toEqual([{ path: 'name', message: 'Must be unique' }]);
    expect(JSON.stringify(error)).not.toMatch(/constraint|sites_|prisma/i);
  });

  it('every error code maps to the HTTP status of the contract', () => {
    expect(ERROR_CODES).toEqual({
      VALIDATION_ERROR: 400,
      IDEMPOTENCY_KEY_REQUIRED: 400,
      UNAUTHENTICATED: 401,
      INVALID_CREDENTIALS: 401,
      SESSION_REVOKED: 401,
      FORBIDDEN: 403,
      CSRF_FAILED: 403,
      MFA_ENROLLMENT_REQUIRED: 403,
      PASSWORD_CHANGE_REQUIRED: 403,
      NOT_FOUND: 404,
      CONFLICT: 409,
      INVALID_STATE_TRANSITION: 409,
      IDEMPOTENCY_KEY_REUSED: 409,
      IDEMPOTENCY_IN_PROGRESS: 409,
      UNPROCESSABLE: 422,
      ACCOUNT_LOCKED: 423,
      RATE_LIMITED: 429,
      INTERNAL_ERROR: 500,
      NOT_IMPLEMENTED: 501,
      STREAMING_UNAVAILABLE: 503,
    });
  });
});

describe('module registry', () => {
  it.each([
    '/cameras',
  ])('implemented module endpoint %s requires authentication (401)', async (path) => {
    expectEnvelope(await supertest(app).get(`/api/v1${path}`), 401, 'UNAUTHENTICATED');
  });

  it('stream session deletion passes through CSRF before authentication', async () => {
    expectEnvelope(
      await supertest(app).delete('/api/v1/stream-sessions/6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11'),
      403,
      'CSRF_FAILED',
    );
  });

  it('module mutations pass through CSRF protection before authentication', async () => {
    expectEnvelope(await supertest(app).post('/api/v1/attendance/check-in').send({}), 403, 'CSRF_FAILED');
    const client = new ApiClient();
    await client.fetchCsrf();
    expectEnvelope(await client.post('/api/v1/attendance/check-in', {}), 401, 'UNAUTHENTICATED');
  });

  it.each([
    '/departments',
    '/employees',
    '/employees/me',
    '/shifts',
    '/attendance/me/today',
    '/attendance',
    '/attendance/corrections',
    '/dashboard/summary',
    '/reports/attendance?from=2026-11-01&to=2026-11-30',
    '/reports/working-hours?from=2026-11-01&to=2026-11-30',
    '/reports/camera-health?from=2026-11-01&to=2026-11-30',
  ])('workforce endpoint %s requires authentication (401)', async (path) => {
    expectEnvelope(await supertest(app).get(`/api/v1${path}`), 401, 'UNAUTHENTICATED');
  });

  it('/internal/mediamtx is mounted outside /api/v1, without CSRF or cookie auth', async () => {
    // No CSRF token, no cookies, foreign Origin: the request reaches the internal router.
    const response = await supertest(app)
      .post('/internal/mediamtx/auth')
      .set('Origin', 'http://mediamtx.internal')
      .send({ action: 'read', path: 'cam_x' });
    expect(response.status).toBe(401);
    expect(response.text).toBe('');
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    await supertest(app).post('/api/v1/internal/mediamtx/auth').send({}).expect(403); // not under the API prefix
  });

  it('lists every first-release module exactly once with a unique mount point', () => {
    const names = modules.map((module) => module.name);
    expect(names).toEqual([
      'health',
      'auth',
      'organization',
      'sites',
      'users',
      'roles',
      'permissions',
      'audit',
      'departments',
      'employees',
      'shifts',
      'attendance',
      'dashboard',
      'reports',
      'cameras',
      'streaming',
      'streaming-internal',
    ]);
    const mounts = modules.map((module) => `${module.mount ?? 'api'}:${module.basePath}`);
    expect(new Set(mounts).size).toBe(mounts.length);
    expect(modules.find((module) => module.name === 'cameras')?.basePath).toBe('/cameras');
    expect(modules.find((module) => module.name === 'streaming')?.basePath).toBe('/stream-sessions');
    expect(modules.find((module) => module.name === 'streaming-internal')).toMatchObject({
      mount: 'root',
      basePath: '/internal/mediamtx',
    });
  });

  it('a module added to the list is mounted with the full kernel (auth, permissions, envelope)', async () => {
    const router = Router();
    router.get('/', requireAuth, requirePermission('audit:read', { organizationWide: true }), (req, res) => {
      res.json({ data: { organizationId: req.principal!.organizationId } });
    });
    const testApp = createApp({ modules: [...modules, { name: 'extra', basePath: '/extra', router }] });
    const org = await createOrganization();

    expectEnvelope(await supertest(testApp).get('/api/v1/extra'), 401, 'UNAUTHENTICATED');
    const employee = await loginAs(await createUserWithRole(org, 'EMPLOYEE'), testApp);
    expectEnvelope(await employee.get('/api/v1/extra'), 403, 'FORBIDDEN');
    const auditor = await loginAs(await createUserWithRole(org, 'AUDITOR'), testApp);
    const ok = await auditor.get('/api/v1/extra').expect(200);
    expect(ok.body).toEqual({ data: { organizationId: org.organization.id } });
  });
});

describe('maintenance job', () => {
  it('purges old idempotency keys and long-dead sessions, keeping live data', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const day = 24 * 60 * 60 * 1000;
    const base = { organizationId: org.organization.id, userId: user.id };

    await prisma.idempotencyKey.createMany({
      data: [
        {
          ...base,
          operation: 'op',
          key: 'old-key-0001',
          requestHash: 'h',
          createdAt: new Date(Date.now() - 2 * day),
        },
        { ...base, operation: 'op', key: 'new-key-0001', requestHash: 'h' },
      ],
    });
    const session = (refreshTokenHash: string, overrides: object) =>
      prisma.session.create({
        data: { ...base, refreshTokenHash, expiresAt: new Date(Date.now() + 7 * day), ...overrides },
      });
    await session('live', {});
    await session('recently-expired', { expiresAt: new Date(Date.now() - day) });
    await session('long-expired', { expiresAt: new Date(Date.now() - 31 * day) });
    await session('long-revoked', { revokedAt: new Date(Date.now() - 31 * day) });

    expect(await runMaintenance()).toEqual({ idempotencyKeys: 1, sessions: 2 });
    expect((await prisma.idempotencyKey.findMany()).map((row) => row.key)).toEqual(['new-key-0001']);
    expect(
      (await prisma.session.findMany({ orderBy: { refreshTokenHash: 'asc' } })).map(
        (row) => row.refreshTokenHash,
      ),
    ).toEqual(['live', 'recently-expired']);
  });
});
