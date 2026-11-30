import type { Role, Site, User } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import type { SystemRoleKey } from '../../src/common/auth/permissions';
import { ApiClient, loginAs, type ErrorBody } from '../helpers/api';
import {
  createOrganization,
  createRole,
  createSite,
  createUser,
  createUserWithRole,
  type TestOrganization,
} from '../helpers/factories';

/**
 * Server-side enforcement of role and site permissions for EVERY Phase A endpoint.
 * Each endpoint is called by each system role (organization-wide grant, except the operator
 * who — like the seed — is limited to one site), by an ADMIN whose grant is limited to a site,
 * and anonymously. The expectation table is derived by hand from docs/API-CONTRACT.md §3–§4.
 */

type Fixture = {
  org: TestOrganization;
  headOffice: Site;
  warehouse: Site;
  /** An ordinary EMPLOYEE-role user to manage. */
  target: User;
  /** A custom role without users. */
  customRole: Role;
};

type Actor = SystemRoleKey | 'SITE_LIMITED_ADMIN';
const ACTORS: Actor[] = [
  'SUPER_ADMIN',
  'ADMIN',
  'MANAGER',
  'SECURITY_OPERATOR',
  'EMPLOYEE',
  'AUDITOR',
  'SITE_LIMITED_ADMIN',
];

type Endpoint = {
  name: string;
  method: 'get' | 'post' | 'patch' | 'delete';
  path: (fixture: Fixture) => string;
  body?: (fixture: Fixture) => object;
  success: number;
  allowed: Actor[];
};

const ADMINS: Actor[] = ['SUPER_ADMIN', 'ADMIN'];
const READERS: Actor[] = ['SUPER_ADMIN', 'ADMIN', 'AUDITOR'];

const ENDPOINTS: Endpoint[] = [
  { name: 'GET /organization', method: 'get', path: () => '/organization', success: 200, allowed: READERS },
  {
    name: 'PATCH /organization',
    method: 'patch',
    path: () => '/organization',
    body: () => ({ name: 'Renamed Org' }),
    success: 200,
    allowed: ['SUPER_ADMIN'],
  },
  {
    name: 'GET /sites',
    method: 'get',
    path: () => '/sites',
    success: 200,
    // sites:read, or cameras:read / employees:read for pickers — site-limited grants included.
    allowed: ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'SECURITY_OPERATOR', 'AUDITOR', 'SITE_LIMITED_ADMIN'],
  },
  {
    name: 'POST /sites',
    method: 'post',
    path: () => '/sites',
    body: () => ({ name: 'New Site' }),
    success: 201,
    allowed: ADMINS,
  },
  {
    name: 'GET /sites/:siteId',
    method: 'get',
    path: (f) => `/sites/${f.headOffice.id}`,
    success: 200,
    allowed: ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'SECURITY_OPERATOR', 'AUDITOR', 'SITE_LIMITED_ADMIN'],
  },
  {
    name: 'PATCH /sites/:siteId',
    method: 'patch',
    path: (f) => `/sites/${f.headOffice.id}`,
    body: () => ({ address: '1 New Street' }),
    success: 200,
    allowed: ADMINS,
  },
  { name: 'GET /users', method: 'get', path: () => '/users', success: 200, allowed: READERS },
  {
    name: 'POST /users',
    method: 'post',
    path: () => '/users',
    body: (f) => ({
      email: 'new.person@matrix.test',
      fullName: 'New Person',
      password: 'Initial-Password-1',
      roles: [{ roleId: f.org.roles.EMPLOYEE.id, siteId: null }],
    }),
    success: 201,
    allowed: ADMINS,
  },
  {
    name: 'GET /users/:userId',
    method: 'get',
    path: (f) => `/users/${f.target.id}`,
    success: 200,
    allowed: READERS,
  },
  {
    name: 'PATCH /users/:userId',
    method: 'patch',
    path: (f) => `/users/${f.target.id}`,
    body: () => ({ fullName: 'Renamed Person' }),
    success: 200,
    allowed: ADMINS,
  },
  {
    name: 'POST /users/:userId/reset-password',
    method: 'post',
    path: (f) => `/users/${f.target.id}/reset-password`,
    body: () => ({ newPassword: 'Temporary-Password-1' }),
    success: 204,
    allowed: ADMINS,
  },
  {
    name: 'POST /users/:userId/reset-mfa',
    method: 'post',
    path: (f) => `/users/${f.target.id}/reset-mfa`,
    success: 204,
    allowed: ADMINS,
  },
  {
    name: 'POST /users/:userId/revoke-sessions',
    method: 'post',
    path: (f) => `/users/${f.target.id}/revoke-sessions`,
    success: 204,
    allowed: ADMINS,
  },
  // Role list doubles as the picker of the user form: roles:read OR users:read.
  { name: 'GET /roles', method: 'get', path: () => '/roles', success: 200, allowed: READERS },
  {
    name: 'POST /roles',
    method: 'post',
    path: () => '/roles',
    body: () => ({ name: 'Gate Keeper', dataScope: 'SELF', permissions: ['attendance:self'] }),
    success: 201,
    allowed: ['SUPER_ADMIN'],
  },
  {
    name: 'GET /roles/:roleId',
    method: 'get',
    path: (f) => `/roles/${f.customRole.id}`,
    success: 200,
    allowed: READERS,
  },
  {
    name: 'PATCH /roles/:roleId',
    method: 'patch',
    path: (f) => `/roles/${f.customRole.id}`,
    body: () => ({ description: 'Updated' }),
    success: 200,
    allowed: ['SUPER_ADMIN'],
  },
  {
    name: 'DELETE /roles/:roleId',
    method: 'delete',
    path: (f) => `/roles/${f.customRole.id}`,
    success: 204,
    allowed: ['SUPER_ADMIN'],
  },
  { name: 'GET /permissions', method: 'get', path: () => '/permissions', success: 200, allowed: READERS },
  { name: 'GET /audit-logs', method: 'get', path: () => '/audit-logs', success: 200, allowed: READERS },
];

async function buildFixture(): Promise<Fixture> {
  const org = await createOrganization();
  const headOffice = await createSite(org.organization.id, { name: 'Head Office' });
  const warehouse = await createSite(org.organization.id, { name: 'Warehouse' });
  // Keeps "at least one active super admin" true whatever the actor does.
  await createUserWithRole(org, 'SUPER_ADMIN');
  const target = await createUserWithRole(org, 'EMPLOYEE');
  const customRole = await createRole(org.organization.id, {
    permissions: ['attendance:self'],
    dataScope: 'SELF',
  });
  return { org, headOffice, warehouse, target, customRole };
}

async function clientFor(actor: Actor, fixture: Fixture): Promise<ApiClient> {
  const { org, headOffice } = fixture;
  if (actor === 'SITE_LIMITED_ADMIN') {
    return loginAs(
      await createUser(org.organization.id, {
        grants: [{ roleId: org.roles.ADMIN.id, siteId: headOffice.id }],
      }),
    );
  }
  if (actor === 'SECURITY_OPERATOR') {
    return loginAs(await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: headOffice.id }));
  }
  return loginAs(await createUserWithRole(org, actor));
}

function call(client: ApiClient, endpoint: Endpoint, fixture: Fixture) {
  const path = `/api/v1${endpoint.path(fixture)}`;
  const body = endpoint.body?.(fixture);
  switch (endpoint.method) {
    case 'get':
      return client.get(path);
    case 'post':
      return client.post(path, body);
    case 'patch':
      return client.patch(path, body);
    case 'delete':
      return client.delete(path);
  }
}

describe.each(ENDPOINTS)('$name', (endpoint) => {
  it('requires authentication (401 UNAUTHENTICATED)', async () => {
    const fixture = await buildFixture();
    const anonymous = new ApiClient();
    await anonymous.fetchCsrf();
    const response = await call(anonymous, endpoint, fixture);
    expect(response.status).toBe(401);
    expect((response.body as ErrorBody).error.code).toBe('UNAUTHENTICATED');
  });

  it.each(ACTORS)('%s', async (actor) => {
    const fixture = await buildFixture();
    const client = await clientFor(actor, fixture);
    const response = await call(client, endpoint, fixture);

    if (endpoint.allowed.includes(actor)) {
      expect(response.status, JSON.stringify(response.body)).toBe(endpoint.success);
    } else {
      expect(response.status, JSON.stringify(response.body)).toBe(403);
      expect((response.body as ErrorBody).error.code).toBe('FORBIDDEN');
    }
  });
});
