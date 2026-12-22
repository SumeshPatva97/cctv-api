import { describe, expect, it } from 'vitest';
import { audit } from '../../src/common/audit/audit';
import { auditLogSchema } from '../../src/modules/audit/audit.schema';
import { loginAs, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import { createOrganization, createUserWithRole } from '../helpers/factories';

const dataOf = <T>(response: { body: unknown }) => (response.body as { data: T }).data;
/** created_at has millisecond precision; keep consecutive rows on distinct timestamps. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function setup() {
  const org = await createOrganization({ timezone: 'Asia/Kolkata' });
  const admin = await createUserWithRole(org, 'SUPER_ADMIN', {
    fullName: 'Ada Admin',
    email: 'ada@audit.test',
  });
  const other = await createUserWithRole(org, 'ADMIN', { fullName: 'Otto Other', email: 'otto@audit.test' });
  return { org, admin, other, client: await loginAs(admin) };
}

describe('audit.record', () => {
  it('captures actor, request id and IP from the request, inside the same transaction', async () => {
    const { org, admin, client } = await setup();
    const response = await client.post('/api/v1/sites', { name: 'Audited Site' }).expect(201);
    const siteId = dataOf<{ id: string }>(response).id;

    const [row] = await auditRows(org.organization.id, 'site.created');
    expect(row).toMatchObject({
      organizationId: org.organization.id,
      actorUserId: admin.id,
      action: 'site.created',
      entityType: 'site',
      entityId: siteId,
      requestId: response.headers['x-request-id'],
    });
    expect(row?.requestId).toMatch(/^req_[0-9a-f]{24}$/);
    expect(row?.ipAddress).toMatch(/127\.0\.0\.1|::1/);
  });

  it('rolls back together with the business transaction', async () => {
    const { org, admin } = await setup();
    await expect(
      prisma.$transaction(async (tx) => {
        await audit.record(
          { tx, organizationId: org.organization.id, actorUserId: admin.id },
          { action: 'test.rolled_back', entityType: 'test' },
        );
        throw new Error('business failure');
      }),
    ).rejects.toThrow('business failure');
    expect(await auditRows(org.organization.id, 'test.rolled_back')).toHaveLength(0);
  });

  it('strips sensitive keys from metadata before storing', async () => {
    const { org, admin } = await setup();
    await audit.record(
      { organizationId: org.organization.id, actorUserId: admin.id },
      {
        action: 'test.sanitized',
        entityType: 'test',
        metadata: {
          reason: 'kept',
          password: 'hunter2',
          after: {
            name: 'Cam 1',
            rtspPassword: 'p',
            apiToken: 't',
            passwordHash: 'h',
            credentials: { u: 1 },
            nested: [{ secretKey: 's', ok: 1 }],
          },
        },
      },
    );
    const [row] = await auditRows(org.organization.id, 'test.sanitized');
    expect(row?.metadata).toEqual({ reason: 'kept', after: { name: 'Cam 1', nested: [{ ok: 1 }] } });
  });

  it('refuses to write without an organization', async () => {
    await expect(audit.record({}, { action: 'test.orphan', entityType: 'test' })).rejects.toThrow(
      /organizationId/,
    );
  });
});

describe('GET /audit-logs', () => {
  it('returns entries newest first with the actor joined', async () => {
    const { org, admin, client } = await setup();
    await client.post('/api/v1/sites', { name: 'One' }).expect(201);
    await client.post('/api/v1/sites', { name: 'Two' }).expect(201);
    await tick();
    await audit.record(
      { organizationId: org.organization.id, actorUserId: null },
      { action: 'system.job_ran', entityType: 'job' },
    );

    const response = await client.get('/api/v1/audit-logs').expect(200);
    const rows = dataOf<unknown[]>(response).map((row) => auditLogSchema.parse(row));
    expect((response.body as { meta: unknown }).meta).toEqual({
      page: 1,
      pageSize: 20,
      total: 3,
      totalPages: 1,
    });
    expect(rows.map((row) => row.action)).toEqual(['system.job_ran', 'site.created', 'site.created']);
    expect(rows[0]?.actor).toBeNull();
    expect(rows[1]).toMatchObject({
      entityType: 'site',
      actor: { id: admin.id, fullName: 'Ada Admin', email: 'ada@audit.test' },
      metadata: { after: { name: 'Two' } },
    });
    expect(rows[1]?.requestId).toMatch(/^req_/);

    const ascending = dataOf<Array<{ action: string }>>(
      await client.get('/api/v1/audit-logs?sort=createdAt:asc').expect(200),
    );
    expect(ascending.map((row) => row.action)).toEqual(['site.created', 'site.created', 'system.job_ran']);
  });

  it('filters by actor, action, entity, free text and date range; paginates', async () => {
    const { org, admin, other, client } = await setup();
    const ctx = (actorUserId: string) => ({ organizationId: org.organization.id, actorUserId });
    await audit.record(ctx(admin.id), { action: 'camera.created', entityType: 'camera', entityId: 'cam-1' });
    await tick();
    await audit.record(
      { ...ctx(other.id), requestId: 'req_FindMe42' },
      { action: 'camera.deleted', entityType: 'camera', entityId: 'cam-1' },
    );
    await tick();
    await audit.record(ctx(other.id), {
      action: 'employee.created',
      entityType: 'employee',
      entityId: 'emp-9',
    });

    const actions = async (query: string) =>
      dataOf<Array<{ action: string }>>(
        await client.get(`/api/v1/audit-logs?sort=createdAt:asc&${query}`).expect(200),
      ).map((row) => row.action);

    expect(await actions(`actorUserId=${other.id}`)).toEqual(['camera.deleted', 'employee.created']);
    expect(await actions('action=camera.created')).toEqual(['camera.created']);
    expect(await actions('entityType=camera')).toEqual(['camera.created', 'camera.deleted']);
    expect(await actions('entityType=camera&entityId=cam-1')).toEqual(['camera.created', 'camera.deleted']);
    expect(await actions('entityId=emp-9')).toEqual(['employee.created']);
    expect(await actions('q=EMPLOYEE')).toEqual(['employee.created']);
    expect(await actions('q=otto')).toEqual(['camera.deleted', 'employee.created']);
    // The id shown in an error toast finds the request's audit rows.
    expect(await actions('q=req_findme42')).toEqual(['camera.deleted']);

    const page = await client.get('/api/v1/audit-logs?sort=createdAt:asc&pageSize=2&page=2').expect(200);
    expect(page.body).toMatchObject({
      data: [{ action: 'employee.created' }],
      meta: { page: 2, pageSize: 2, total: 3, totalPages: 2 },
    });

    // Date bounds: a bare date is the whole local day in the organization timezone (Asia/Kolkata).
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    expect(await actions(`from=${today}&to=${today}`)).toHaveLength(3);
    expect(await actions('to=2020-01-01')).toEqual([]);
    expect(await actions('from=2999-01-01')).toEqual([]);
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(await actions(`from=${encodeURIComponent(past)}&to=${encodeURIComponent(future)}`)).toHaveLength(
      3,
    );
    expect(await actions(`from=${encodeURIComponent(future)}`)).toEqual([]);
  });

  it('validates query parameters', async () => {
    const { client } = await setup();
    for (const query of ['from=yesterday', 'actorUserId=me', 'sort=action:asc', 'pageSize=500']) {
      const response = await client.get(`/api/v1/audit-logs?${query}`).expect(400);
      expect((response.body as ErrorBody).error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('is read-only: there is no way to change or delete entries through the API', async () => {
    const { org, admin, client } = await setup();
    const row = await audit.record(
      { organizationId: org.organization.id, actorUserId: admin.id },
      { action: 'test.immutable', entityType: 'test' },
    );
    await client.delete(`/api/v1/audit-logs/${row.id}`).expect(404);
    await client.patch(`/api/v1/audit-logs/${row.id}`, { action: 'x' }).expect(404);
    await client.post('/api/v1/audit-logs', { action: 'x' }).expect(404);
    expect(await auditRows(org.organization.id, 'test.immutable')).toHaveLength(1);
  });
});
