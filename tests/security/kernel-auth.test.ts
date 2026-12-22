import { authenticator } from 'otplib';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_COOKIE, REFRESH_COOKIE } from '../../src/common/auth/cookies';
import { signMfaToken } from '../../src/common/auth/tokens';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import { LOCKOUT_SECONDS, MAX_FAILED_LOGINS } from '../../src/modules/auth/auth.service';
import { runSeed } from '../../src/seed/seed';
import { ApiClient, loginAs, type ErrorBody } from '../helpers/api';
import { prisma, truncateAllTables } from '../helpers/db';
import { TEST_PASSWORD, createOrganization, createUserWithRole } from '../helpers/factories';

/**
 * Security review — authentication, session and MFA (fork A; findings are documented in
 * docs/ops/SECURITY-REVIEW.md under the same ids).
 *
 * `it(...)`       = a control that was verified and must keep passing. Findings that were fixed
 *                   and re-verified live on as ordinary tests in the "fixed findings (regression)"
 *                   block, with their id in the title.
 * `finding(...)`  = asserts the SECURE behaviour for a finding that is still OPEN. Skipped by
 *                   default so the suite stays green; run with SECURITY_FINDINGS=1 to see it fail
 *                   until the application code is fixed.
 */
const finding = process.env.SECURITY_FINDINGS === '1' ? it : it.skip;

const errorCode = (response: { body: unknown }) => (response.body as Partial<ErrorBody>).error?.code;

beforeEach(async () => {
  await truncateAllTables();
  await resetRateLimiters();
});

async function enrolMfa(client: ApiClient): Promise<string> {
  const setup = await client.post('/api/v1/auth/mfa/setup').expect(200);
  const { secret } = (setup.body as { data: { secret: string } }).data;
  await client.post('/api/v1/auth/mfa/enable', { code: authenticator.generate(secret) }).expect(204);
  return secret;
}

describe('controls: sessions and cookies', () => {
  it('never returns password hashes, MFA secrets or refresh-token hashes from identity endpoints', async () => {
    const org = await createOrganization();
    const admin = await createUserWithRole(org, 'SUPER_ADMIN');
    const client = await loginAs(admin);
    await client.post('/api/v1/auth/mfa/setup').expect(200); // stores an encrypted TOTP secret

    const bodies = await Promise.all([
      client.get('/api/v1/auth/me').expect(200),
      client.get('/api/v1/users').expect(200),
      client.get(`/api/v1/users/${admin.id}`).expect(200),
      client.get('/api/v1/audit-logs').expect(200),
    ]);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: admin.id } });
    const session = await prisma.session.findFirstOrThrow({ where: { userId: admin.id } });
    for (const response of bodies) {
      const text = JSON.stringify(response.body);
      expect(text).not.toContain('$argon2');
      expect(text).not.toContain(row.passwordHash);
      expect(text).not.toContain(row.mfaSecretEncrypted as string);
      expect(text).not.toContain(session.refreshTokenHash);
      expect(text).not.toMatch(/passwordHash|mfaSecret|refreshToken/i);
    }
  });

  it('an MFA challenge token is not accepted as an access cookie (audience separation)', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = new ApiClient();
    client.setCookie(ACCESS_COOKIE, signMfaToken(user.id));
    expect(errorCode(await client.get('/api/v1/auth/me').expect(401))).toBe('UNAUTHENTICATED');
  });

  it('a refresh token is useless as an access cookie and vice versa', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = await loginAs(user);
    const access = client.cookie(ACCESS_COOKIE) as string;
    const refresh = client.cookie(REFRESH_COOKIE) as string;

    const swapped = new ApiClient();
    await swapped.fetchCsrf();
    swapped.setCookie(ACCESS_COOKIE, refresh);
    swapped.setCookie(REFRESH_COOKIE, access, '/api/v1/auth');
    expect(errorCode(await swapped.get('/api/v1/auth/me').expect(401))).toBe('UNAUTHENTICATED');
    expect(errorCode(await swapped.post('/api/v1/auth/refresh').expect(401))).toBe('UNAUTHENTICATED');
    // The legitimate session was not disturbed by the failed attempts.
    await client.get('/api/v1/auth/me').expect(200);
  });

  it('the per-IP login limit cannot be bypassed with X-Forwarded-For while TRUST_PROXY=false', async () => {
    // vitest.config.mts: RATE_LIMIT_LOGIN_MAX=12, TRUST_PROXY=false.
    const client = new ApiClient();
    await client.fetchCsrf();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 13; attempt += 1) {
      const response = await client
        .post('/api/v1/auth/login', { email: `nobody-${attempt}@test.local`, password: 'wrong-password' })
        .set('X-Forwarded-For', `203.0.113.${attempt + 1}`);
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 12)).toEqual(Array<number>(12).fill(401));
    expect(statuses[12]).toBe(429);
  });

  it('a locked account stays locked even for the correct password, and failures are audited', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const client = new ApiClient();
    for (let attempt = 0; attempt < MAX_FAILED_LOGINS; attempt += 1) {
      await client.login(user.email, 'wrong-password');
    }
    const locked = await client.login(user.email, TEST_PASSWORD);
    expect(locked.status).toBe(423);
    expect(locked.headers['retry-after']).toBeDefined();
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: 'auth.account_locked', entityId: user.id } })).toBe(
      1,
    );
  });
});

describe('fixed findings (regression): authentication', () => {
  it('A-01 a refresh token two rotations old is treated as theft and revokes the session', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const victim = await loginAs(user);
    const stolen = victim.cookie(REFRESH_COOKIE) as string;

    // The thief uses the stolen token first and immediately rotates twice.
    const thief = new ApiClient();
    await thief.fetchCsrf();
    thief.setCookie(REFRESH_COOKIE, stolen, '/api/v1/auth');
    await thief.post('/api/v1/auth/refresh').expect(200);
    await thief.post('/api/v1/auth/refresh').expect(200);

    // The victim's browser now presents the original token (two generations old).
    const response = await victim.post('/api/v1/auth/refresh');
    const session = await prisma.session.findUniqueOrThrow({ where: { id: victim.sessionId as string } });

    // Secure behaviour: re-use of ANY superseded token of the family ends the session, so the
    // thief loses access. Before the fix the token was simply "unknown" (401 UNAUTHENTICATED)
    // and the thief kept a live session for up to 30 days.
    const thiefStillIn = (await thief.get('/api/v1/auth/me')).status === 200;
    expect({ code: errorCode(response), sessionRevoked: session.revokedAt !== null, thiefStillIn }).toEqual({
      code: 'SESSION_REVOKED',
      sessionRevoked: true,
      thiefStillIn: false,
    });
  });

  it('A-03 login answers identically for unknown and existing e-mails after repeated failures', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const client = new ApiClient();

    const probe = async (email: string): Promise<number[]> => {
      const statuses: number[] = [];
      for (let attempt = 0; attempt < MAX_FAILED_LOGINS + 1; attempt += 1) {
        statuses.push((await client.login(email, 'wrong-password')).status);
      }
      return statuses;
    };
    const existing = await probe(user.email);
    const unknown = await probe('does-not-exist@test.local');
    // Before the fix: existing → [401,401,401,401,423,423], unknown → [401 × 6]: the 423 revealed
    // which addresses are registered.
    expect(existing).toEqual(unknown);
  });

  it('A-04 a TOTP code is accepted only once (no replay inside its validity window)', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const secret = await enrolMfa(await loginAs(user));
    const code = authenticator.generate(secret);

    const first = new ApiClient();
    const step1 = await first.login(user.email);
    const { mfaToken } = (step1.body as { data: { mfaToken: string } }).data;
    await first.post('/api/v1/auth/mfa/verify', { mfaToken, code }).expect(200);

    // An observer of the code (shoulder surfing, phishing proxy) replays it with the password.
    const second = new ApiClient();
    const again = await second.login(user.email);
    const replay = await second.post('/api/v1/auth/mfa/verify', {
      mfaToken: (again.body as { data: { mfaToken: string } }).data.mfaToken,
      code,
    });
    expect(replay.status).toBe(401);
  });

  it('A-04 an mfaToken is single-use', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const secret = await enrolMfa(await loginAs(user));

    const client = new ApiClient();
    const step1 = await client.login(user.email);
    const { mfaToken } = (step1.body as { data: { mfaToken: string } }).data;
    await client
      .post('/api/v1/auth/mfa/verify', { mfaToken, code: authenticator.generate(secret) })
      .expect(200);

    const other = new ApiClient();
    await other.fetchCsrf();
    const reused = await other.post('/api/v1/auth/mfa/verify', {
      mfaToken,
      code: authenticator.generate(secret),
    });
    expect(reused.status).toBe(401);
  });

  it('A-02 the production bootstrap enforces MFA for privileged roles', async () => {
    await runSeed(prisma, {
      NODE_ENV: 'production',
      ALLOW_PRODUCTION_SEED: 'bootstrap',
      BOOTSTRAP_ADMIN_EMAIL: 'root@security-review.test',
      BOOTSTRAP_ADMIN_PASSWORD: 'A-Long-Bootstrap-Passphrase-1',
    } as NodeJS.ProcessEnv);
    const organization = await prisma.organization.findFirstOrThrow();
    // Plan doc 08 §1: "MFA for privileged roles". Before the fix the bootstrap organization was
    // created with enforceMfaForPrivilegedRoles=false, so the first super admin was password-only.
    expect(organization.settings).toMatchObject({ enforceMfaForPrivilegedRoles: true });
  });

  it('A-10 simultaneous wrong passwords cannot out-run the lockout', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const client = new ApiClient();
    await client.fetchCsrf();

    // Ten guesses fired at once: before the fix every one of them was evaluated before the fifth
    // failure locked the account, so the right password in position 10 still signed in.
    const guesses = [...Array<string>(9).fill('wrong-password'), TEST_PASSWORD];
    const responses = await Promise.all(
      guesses.map((password) => client.post('/api/v1/auth/login', { email: user.email, password })),
    );
    expect(responses[9]?.status).not.toBe(200);
  });
});

describe('open findings: authentication', () => {
  finding(
    'D-01 pausing before the fifth failure does not tell a registered e-mail from an unknown one',
    async () => {
      const org = await createOrganization();
      const user = await createUserWithRole(org, 'EMPLOYEE');
      const client = new ApiClient();
      const unknownEmail = 'does-not-exist@test.local';
      const attempt = async (email: string) => (await client.login(email, 'wrong-password')).status;

      const start = Date.now();
      vi.useFakeTimers({ toFake: ['Date'], now: start });
      try {
        const existing: number[] = [];
        const unknown: number[] = [];
        for (let count = 0; count < MAX_FAILED_LOGINS - 1; count += 1) {
          existing.push(await attempt(user.email));
          unknown.push(await attempt(unknownEmail));
        }
        // The failures of an address without an account are forgotten LOCKOUT_SECONDS after the
        // last one (common/auth/ephemeral.ts); users.failed_login_count never expires. So after a
        // pause the fifth failure answers 423 for a registered address and 401 for an unknown one.
        vi.setSystemTime(start + (LOCKOUT_SECONDS + 60) * 1000);
        existing.push(await attempt(user.email));
        unknown.push(await attempt(unknownEmail));
        expect(existing).toEqual(unknown);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
