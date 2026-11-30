import supertest from 'supertest';
import { describe, expect, it } from 'vitest';
import { ApiClient, app, loginAs, type ErrorBody } from '../helpers/api';
import { prisma } from '../helpers/db';
import { createOrganization, createUserWithRole } from '../helpers/factories';

const errorCode = (response: { body: unknown }) => (response.body as ErrorBody).error.code;

describe('CSRF protection (double submit + origin allowlist)', () => {
  it('rejects a mutation without the X-CSRF-Token header', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    client.sendCsrfHeader = false;

    const response = await client.post('/api/v1/sites', { name: 'No token' }).expect(403);
    expect(errorCode(response)).toBe('CSRF_FAILED');
    expect((response.body as ErrorBody).error.requestId).toBe(response.headers['x-request-id']);
    expect(await prisma.site.count()).toBe(0);
  });

  it('rejects a header that does not match the cookie', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    const other = await new ApiClient().fetchCsrf(); // a perfectly valid token — of another browser

    const response = await client
      .post('/api/v1/sites', { name: 'Mismatch' })
      .set('X-CSRF-Token', other)
      .expect(403);
    expect(errorCode(response)).toBe('CSRF_FAILED');
  });

  it('rejects a matching but unsigned token (cookie planted by an attacker)', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));
    client.setCookie('cctv_csrf', 'attacker-chosen-value');

    const response = await client.post('/api/v1/sites', { name: 'Forged' }).expect(403);
    expect(errorCode(response)).toBe('CSRF_FAILED');
  });

  it('rejects a mutation without the cookie', async () => {
    const token = await new ApiClient().fetchCsrf();
    const response = await supertest(app)
      .post('/api/v1/auth/login')
      .set('X-CSRF-Token', token)
      .send({ email: 'a@b.test', password: 'whatever-123' })
      .expect(403);
    expect(errorCode(response)).toBe('CSRF_FAILED');
  });

  it('applies to login, refresh and logout as well', async () => {
    for (const path of ['/api/v1/auth/login', '/api/v1/auth/refresh', '/api/v1/auth/logout']) {
      const response = await supertest(app).post(path).send({}).expect(403);
      expect(errorCode(response)).toBe('CSRF_FAILED');
    }
  });

  it('rejects mutations from an origin outside the allowlist even with a valid token', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));

    const evil = await client
      .post('/api/v1/sites', { name: 'Cross-site' })
      .set('Origin', 'https://evil.example')
      .expect(403);
    expect(errorCode(evil)).toBe('CSRF_FAILED');

    const lookalike = await client
      .post('/api/v1/sites', { name: 'Cross-site' })
      .set('Origin', 'http://localhost:5173.evil.example')
      .expect(403);
    expect(errorCode(lookalike)).toBe('CSRF_FAILED');

    const opaque = await client
      .post('/api/v1/sites', { name: 'Cross-site' })
      .set('Origin', 'null')
      .expect(403);
    expect(errorCode(opaque)).toBe('CSRF_FAILED');

    const referer = await client
      .post('/api/v1/sites', { name: 'Cross-site' })
      .set('Referer', 'https://evil.example/page')
      .expect(403);
    expect(errorCode(referer)).toBe('CSRF_FAILED');
    expect(await prisma.site.count()).toBe(0);
  });

  it('accepts mutations from an allowed origin and does not require a token for GET', async () => {
    const org = await createOrganization();
    const client = await loginAs(await createUserWithRole(org, 'SUPER_ADMIN'));

    await client
      .post('/api/v1/sites', { name: 'Allowed' })
      .set('Origin', 'http://localhost:5173')
      .expect(201);

    client.sendCsrfHeader = false;
    await client.get('/api/v1/sites').set('Origin', 'http://localhost:5173').expect(200);
  });
});

describe('CORS', () => {
  it('allows credentials only for allowlisted origins', async () => {
    const allowed = await supertest(app)
      .options('/api/v1/auth/login')
      .set('Origin', 'http://localhost:5173')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type,x-csrf-token');
    expect(allowed.status).toBe(204);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');
    expect(allowed.headers['access-control-allow-headers']).toMatch(/X-CSRF-Token/i);
    expect(allowed.headers['access-control-allow-headers']).toMatch(/Idempotency-Key/i);

    const denied = await supertest(app)
      .options('/api/v1/auth/login')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();

    const simple = await supertest(app).get('/api/v1/auth/csrf').set('Origin', 'https://evil.example');
    expect(simple.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('sets security headers and hides the framework', async () => {
    const response = await supertest(app).get('/health/live').expect(200);
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toContain("default-src 'none'");
    expect(response.headers['x-request-id']).toMatch(/^req_[0-9a-f]{24}$/);
  });
});
