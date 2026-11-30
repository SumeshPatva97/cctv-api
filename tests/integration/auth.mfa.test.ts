import { authenticator } from 'otplib';
import { describe, expect, it } from 'vitest';
import { signMfaToken } from '../../src/common/auth/tokens';
import { MAX_FAILED_LOGINS } from '../../src/modules/auth/auth.service';
import { ApiClient, loginAs, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import { TEST_PASSWORD, createOrganization, createUserWithRole } from '../helpers/factories';

const errorCode = (response: { body: unknown }) => (response.body as ErrorBody).error.code;

/** A code that is guaranteed to be wrong for `secret` right now (and in the ±1 step window). */
function wrongCode(secret: string): string {
  const valid = new Set(
    [-30, 0, 30].map((offset) => authenticator.clone({ epoch: Date.now() + offset * 1000 }).generate(secret)),
  );
  for (let candidate = 0; candidate < 1_000_000; candidate += 1) {
    const code = String(candidate).padStart(6, '0');
    if (!valid.has(code)) return code;
  }
  throw new Error('unreachable');
}

async function enrol(client: ApiClient): Promise<string> {
  const setup = await client.post('/api/v1/auth/mfa/setup').expect(200);
  const { secret, otpauthUrl } = (setup.body as { data: { secret: string; otpauthUrl: string } }).data;
  expect(otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
  expect(otpauthUrl).toContain(`secret=${secret}`);
  await client.post('/api/v1/auth/mfa/enable', { code: authenticator.generate(secret) }).expect(204);
  return secret;
}

describe('TOTP MFA', () => {
  it('enrols: setup → enable, storing the secret encrypted', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = await loginAs(user);

    const setup = await client.post('/api/v1/auth/mfa/setup').expect(200);
    const { secret } = (setup.body as { data: { secret: string } }).data;

    // Not enabled until a code proves the authenticator works.
    let row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.mfaEnabled).toBe(false);
    expect(row.mfaSecretEncrypted).toMatch(/^v\d+:/);
    expect(row.mfaSecretEncrypted).not.toContain(secret);

    const bad = await client.post('/api/v1/auth/mfa/enable', { code: wrongCode(secret) }).expect(401);
    expect(errorCode(bad)).toBe('INVALID_CREDENTIALS');
    const malformed = await client.post('/api/v1/auth/mfa/enable', { code: '12ab' }).expect(400);
    expect(errorCode(malformed)).toBe('VALIDATION_ERROR');

    await client.post('/api/v1/auth/mfa/enable', { code: authenticator.generate(secret) }).expect(204);
    row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.mfaEnabled).toBe(true);

    const me = await client.get('/api/v1/auth/me').expect(200);
    expect((me.body as { data: { mfaEnabled: boolean } }).data.mfaEnabled).toBe(true);
    expect(await auditRows(org.organization.id, 'auth.mfa_enabled')).toHaveLength(1);

    // Setting up again while enabled is refused.
    expect(errorCode(await client.post('/api/v1/auth/mfa/setup').expect(409))).toBe('CONFLICT');
  });

  it('requires the second factor at login: password → mfaToken → /auth/mfa/verify', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const secret = await enrol(await loginAs(user));

    const client = new ApiClient();
    const step1 = await client.login(user.email);
    expect(step1.status).toBe(200);
    const challenge = (step1.body as { data: { mfaRequired: boolean; mfaToken: string; user?: unknown } })
      .data;
    expect(challenge.mfaRequired).toBe(true);
    expect(challenge.user).toBeUndefined();
    // No session yet.
    expect(client.cookie('cctv_at')).toBeUndefined();
    expect(client.cookie('cctv_rt')).toBeUndefined();
    await client.get('/api/v1/auth/me').expect(401);

    const bad = await client.post('/api/v1/auth/mfa/verify', {
      mfaToken: challenge.mfaToken,
      code: wrongCode(secret),
    });
    expect(bad.status).toBe(401);
    expect(errorCode(bad)).toBe('INVALID_CREDENTIALS');

    const forged = await client.post('/api/v1/auth/mfa/verify', {
      mfaToken: 'not-a-token',
      code: authenticator.generate(secret),
    });
    expect(forged.status).toBe(401);

    const step2 = await client
      .post('/api/v1/auth/mfa/verify', { mfaToken: challenge.mfaToken, code: authenticator.generate(secret) })
      .expect(200);
    expect((step2.body as { data: { user: { id: string; mfaEnabled: boolean } } }).data.user).toMatchObject({
      id: user.id,
      mfaEnabled: true,
    });
    await client.get('/api/v1/auth/me').expect(200);

    const [audit] = await auditRows(org.organization.id, 'auth.login_succeeded');
    expect(audit?.metadata).toMatchObject({ mfa: true });
  });

  it('counts wrong codes towards the account lockout', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const secret = await enrol(await loginAs(user));
    const client = new ApiClient();
    await client.fetchCsrf();
    const mfaToken = signMfaToken(user.id);

    for (let attempt = 1; attempt < MAX_FAILED_LOGINS; attempt += 1) {
      const response = await client.post('/api/v1/auth/mfa/verify', { mfaToken, code: wrongCode(secret) });
      expect(response.status).toBe(401);
    }
    const locking = await client.post('/api/v1/auth/mfa/verify', { mfaToken, code: wrongCode(secret) });
    expect(locking.status).toBe(423);
    // A correct code no longer helps while locked.
    const locked = await client.post('/api/v1/auth/mfa/verify', {
      mfaToken,
      code: authenticator.generate(secret),
    });
    expect(locked.status).toBe(423);
    expect(errorCode(locked)).toBe('ACCOUNT_LOCKED');
  });

  it('does not accept an access token as mfaToken', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const session = await loginAs(user);
    const secret = await enrol(session);

    const client = new ApiClient();
    await client.fetchCsrf();
    const response = await client.post('/api/v1/auth/mfa/verify', {
      mfaToken: session.cookie('cctv_at'),
      code: authenticator.generate(secret),
    });
    expect(response.status).toBe(401);
  });

  it('disables only with the password AND a current code', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = await loginAs(user);
    const secret = await enrol(client);

    const wrongPassword = await client.post('/api/v1/auth/mfa/disable', {
      password: 'not-my-password',
      code: authenticator.generate(secret),
    });
    expect(wrongPassword.status).toBe(401);
    const badCode = await client.post('/api/v1/auth/mfa/disable', {
      password: TEST_PASSWORD,
      code: wrongCode(secret),
    });
    expect(badCode.status).toBe(401);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).mfaEnabled).toBe(true);

    await client
      .post('/api/v1/auth/mfa/disable', { password: TEST_PASSWORD, code: authenticator.generate(secret) })
      .expect(204);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row).toMatchObject({ mfaEnabled: false, mfaSecretEncrypted: null });
    expect(await auditRows(org.organization.id, 'auth.mfa_disabled')).toHaveLength(1);

    // Plain password login works again.
    const login = await new ApiClient().login(user.email);
    expect((login.body as { data: { user?: unknown } }).data.user).toBeDefined();
  });
});

describe('MFA_ENROLLMENT_REQUIRED gate', () => {
  it('blocks privileged users everywhere except /auth/* until they enrol', async () => {
    const org = await createOrganization({ settings: { enforceMfaForPrivilegedRoles: true } });
    const admin = await createUserWithRole(org, 'ADMIN'); // privileged
    const client = await loginAs(admin);

    const blocked = await client.get('/api/v1/sites').expect(403);
    expect(errorCode(blocked)).toBe('MFA_ENROLLMENT_REQUIRED');
    expect(errorCode(await client.post('/api/v1/sites', { name: 'Nope' }).expect(403))).toBe(
      'MFA_ENROLLMENT_REQUIRED',
    );

    const me = await client.get('/api/v1/auth/me').expect(200);
    expect((me.body as { data: { mfaEnrollmentRequired: boolean } }).data.mfaEnrollmentRequired).toBe(true);

    await enrol(client); // /auth/mfa/* stays reachable
    await client.get('/api/v1/sites').expect(200);
    const after = await client.get('/api/v1/auth/me').expect(200);
    expect((after.body as { data: { mfaEnrollmentRequired: boolean } }).data.mfaEnrollmentRequired).toBe(
      false,
    );
  });

  it('does not apply to non-privileged roles or when the organization does not enforce MFA', async () => {
    const enforcing = await createOrganization({ settings: { enforceMfaForPrivilegedRoles: true } });
    const auditor = await loginAs(await createUserWithRole(enforcing, 'AUDITOR')); // not privileged
    await auditor.get('/api/v1/sites').expect(200);

    const relaxed = await createOrganization();
    const admin = await loginAs(await createUserWithRole(relaxed, 'ADMIN'));
    await admin.get('/api/v1/sites').expect(200);
  });
});
