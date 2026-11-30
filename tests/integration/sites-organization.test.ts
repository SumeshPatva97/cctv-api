import { describe, expect, it } from 'vitest';
import { organizationSchema } from '../../src/modules/organization/organization.schema';
import { siteSchema } from '../../src/modules/sites/sites.schema';
import { loginAs, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import {
  createOrganization,
  createRole,
  createSite,
  createUser,
  createUserWithRole,
} from '../helpers/factories';

const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error;
const dataOf = <T>(response: { body: unknown }) => (response.body as { data: T }).data;

async function setup() {
  const org = await createOrganization({ name: 'Demo Security Co', timezone: 'Asia/Kolkata' });
  const superAdmin = await createUserWithRole(org, 'SUPER_ADMIN');
  return { org, superAdmin, client: await loginAs(superAdmin) };
}

describe('/organization', () => {
  it('returns the organization with complete settings', async () => {
    const { org, client } = await setup();
    const response = await client.get('/api/v1/organization').expect(200);
    expect(organizationSchema.parse(dataOf(response))).toEqual({
      id: org.organization.id,
      name: 'Demo Security Co',
      timezone: 'Asia/Kolkata',
      status: 'ACTIVE',
      settings: {
        enforceMfaForPrivilegedRoles: false,
        defaultLateGraceMinutes: 10,
        auditRetentionDays: 365,
        cameraNoticeText: '',
      },
    });
  });

  it('fills in defaults when stored settings are incomplete or corrupt', async () => {
    const { org, client } = await setup();
    await prisma.organization.update({
      where: { id: org.organization.id },
      data: {
        settings: { defaultLateGraceMinutes: 'ten', cameraNoticeText: 'CCTV in operation', junk: true },
      },
    });
    const settings = dataOf<{ settings: Record<string, unknown> }>(
      await client.get('/api/v1/organization').expect(200),
    ).settings;
    expect(settings).toEqual({
      enforceMfaForPrivilegedRoles: false,
      defaultLateGraceMinutes: 10,
      auditRetentionDays: 365,
      cameraNoticeText: 'CCTV in operation',
    });
  });

  it('patches name, timezone and a partial settings object, with an audit row', async () => {
    const { org, superAdmin, client } = await setup();
    const response = await client
      .patch('/api/v1/organization', {
        name: 'Renamed Co',
        timezone: 'Europe/Berlin',
        settings: { defaultLateGraceMinutes: 5, cameraNoticeText: 'Cameras are monitored' },
      })
      .expect(200);
    expect(dataOf(response)).toMatchObject({
      name: 'Renamed Co',
      timezone: 'Europe/Berlin',
      settings: {
        enforceMfaForPrivilegedRoles: false, // untouched keys are kept
        defaultLateGraceMinutes: 5,
        auditRetentionDays: 365,
        cameraNoticeText: 'Cameras are monitored',
      },
    });

    const [audit] = await auditRows(org.organization.id, 'organization.updated');
    expect(audit).toMatchObject({
      actorUserId: superAdmin.id,
      entityType: 'organization',
      entityId: org.organization.id,
    });
    expect(audit?.metadata).toMatchObject({
      before: { name: 'Demo Security Co', timezone: 'Asia/Kolkata' },
      after: { name: 'Renamed Co', timezone: 'Europe/Berlin', settings: { defaultLateGraceMinutes: 5 } },
    });
  });

  it('rejects invalid timezones, settings and unknown keys', async () => {
    const { client } = await setup();
    const cases: object[] = [
      { timezone: 'Mars/Olympus_Mons' },
      { settings: { defaultLateGraceMinutes: -1 } },
      { settings: { auditRetentionDays: 1 } },
      { settings: { enforceMfaForPrivilegedRoles: 'yes' } },
      { settings: { unknownSetting: true } },
      { status: 'SUSPENDED' },
      { name: '' },
      {},
    ];
    for (const body of cases) {
      const response = await client.patch('/api/v1/organization', body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(errorOf(response).code).toBe('VALIDATION_ERROR');
    }
  });

  it('turning on MFA enforcement gates privileged users without MFA on their next request', async () => {
    const { org, client } = await setup();
    const auditor = await loginAs(await createUserWithRole(org, 'AUDITOR'));

    await client
      .patch('/api/v1/organization', { settings: { enforceMfaForPrivilegedRoles: true } })
      .expect(200);

    expect(errorOf(await client.get('/api/v1/organization').expect(403)).code).toBe(
      'MFA_ENROLLMENT_REQUIRED',
    );
    await auditor.get('/api/v1/organization').expect(200);
  });
});

describe('/sites', () => {
  it('creates, reads, updates and archives sites with audit rows', async () => {
    const { org, superAdmin, client } = await setup();

    const created = await client
      .post('/api/v1/sites', { name: '  Head Office ', address: '1 Demo Plaza', timezone: 'Asia/Kolkata' })
      .expect(201);
    const site = siteSchema.parse(dataOf(created));
    expect(site).toMatchObject({
      name: 'Head Office',
      address: '1 Demo Plaza',
      timezone: 'Asia/Kolkata',
      status: 'ACTIVE',
    });
    expect((await prisma.site.findUniqueOrThrow({ where: { id: site.id } })).organizationId).toBe(
      org.organization.id,
    );

    const minimal = siteSchema.parse(
      dataOf(await client.post('/api/v1/sites', { name: 'Warehouse' }).expect(201)),
    );
    expect(minimal).toMatchObject({ address: null, timezone: null });

    expect(dataOf(await client.get(`/api/v1/sites/${site.id}`).expect(200))).toEqual(site);

    const updated = await client
      .patch(`/api/v1/sites/${site.id}`, { name: 'HQ', address: null, status: 'ARCHIVED' })
      .expect(200);
    expect(dataOf(updated)).toMatchObject({ id: site.id, name: 'HQ', address: null, status: 'ARCHIVED' });

    const rows = (await auditRows(org.organization.id)).filter((row) => row.entityType === 'site');
    expect(rows.map((row) => row.action)).toEqual(['site.created', 'site.created', 'site.archived']);
    expect(rows.every((row) => row.actorUserId === superAdmin.id)).toBe(true);
    expect(rows[2]?.metadata).toMatchObject({
      before: { name: 'Head Office', status: 'ACTIVE' },
      after: { name: 'HQ', status: 'ARCHIVED' },
    });
  });

  it('rejects duplicate names (409) and invalid input (400)', async () => {
    const { client } = await setup();
    await client.post('/api/v1/sites', { name: 'Head Office' }).expect(201);
    const other = dataOf<{ id: string }>(
      await client.post('/api/v1/sites', { name: 'Warehouse' }).expect(201),
    );

    const duplicate = await client.post('/api/v1/sites', { name: 'Head Office' }).expect(409);
    expect(errorOf(duplicate)).toMatchObject({
      code: 'CONFLICT',
      details: [{ path: 'name', message: 'Must be unique' }],
    });
    expect(
      errorOf(await client.patch(`/api/v1/sites/${other.id}`, { name: 'Head Office' }).expect(409)).code,
    ).toBe('CONFLICT');

    expect(errorOf(await client.post('/api/v1/sites', {}).expect(400)).details[0]).toMatchObject({
      path: 'name',
    });
    expect(
      errorOf(await client.post('/api/v1/sites', { name: 'X', timezone: 'Nowhere/Land' }).expect(400))
        .details[0],
    ).toMatchObject({
      path: 'timezone',
    });
    expect(
      errorOf(await client.patch(`/api/v1/sites/${other.id}`, { status: 'DELETED' }).expect(400)).code,
    ).toBe('VALIDATION_ERROR');
    expect(errorOf(await client.patch(`/api/v1/sites/${other.id}`, {}).expect(400)).code).toBe(
      'VALIDATION_ERROR',
    );
    expect(errorOf(await client.get('/api/v1/sites/123').expect(400)).details[0]).toMatchObject({
      path: 'siteId',
    });
  });

  it('filters, searches, sorts and paginates', async () => {
    const { org, client } = await setup();
    await createSite(org.organization.id, { name: 'Alpha Depot', address: 'North Road' });
    await createSite(org.organization.id, { name: 'Bravo Depot', status: 'ARCHIVED' });
    await createSite(org.organization.id, { name: 'Charlie Office', address: 'South Road' });

    const names = async (query: string) =>
      dataOf<Array<{ name: string }>>(await client.get(`/api/v1/sites?${query}`).expect(200)).map(
        (site) => site.name,
      );

    expect(await names('')).toEqual(['Alpha Depot', 'Bravo Depot', 'Charlie Office']);
    expect(await names('sort=name:desc')).toEqual(['Charlie Office', 'Bravo Depot', 'Alpha Depot']);
    expect(await names('status=ACTIVE')).toEqual(['Alpha Depot', 'Charlie Office']);
    expect(await names('q=depot')).toEqual(['Alpha Depot', 'Bravo Depot']);
    expect(await names('q=south')).toEqual(['Charlie Office']);

    const page = await client.get('/api/v1/sites?page=2&pageSize=2').expect(200);
    expect(page.body).toMatchObject({
      data: [{ name: 'Charlie Office' }],
      meta: { page: 2, pageSize: 2, total: 3, totalPages: 2 },
    });
    const empty = await client.get('/api/v1/sites?q=zzz').expect(200);
    expect(empty.body).toEqual({ data: [], meta: { page: 1, pageSize: 20, total: 0, totalPages: 0 } });
  });

  it('a caller limited to one site only sees that site (list and detail)', async () => {
    const { org } = await setup();
    const headOffice = await createSite(org.organization.id, { name: 'Head Office' });
    const warehouse = await createSite(org.organization.id, { name: 'Warehouse' });
    const operator = await loginAs(
      await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: headOffice.id }),
    );

    const list = dataOf<Array<{ id: string }>>(await operator.get('/api/v1/sites').expect(200));
    expect(list.map((site) => site.id)).toEqual([headOffice.id]);
    await operator.get(`/api/v1/sites/${headOffice.id}`).expect(200);
    expect(errorOf(await operator.get(`/api/v1/sites/${warehouse.id}`).expect(404)).code).toBe('NOT_FOUND');

    // A site-limited sites:manage grant is not enough to manage sites (organization-wide resource).
    const siteManagers = await createRole(org.organization.id, {
      permissions: ['sites:read', 'sites:manage'],
    });
    const local = await loginAs(
      await createUser(org.organization.id, { grants: [{ roleId: siteManagers.id, siteId: headOffice.id }] }),
    );
    await local.patch(`/api/v1/sites/${headOffice.id}`, { name: 'Mine now' }).expect(403);
    await local.post('/api/v1/sites', { name: 'Another' }).expect(403);
  });
});
