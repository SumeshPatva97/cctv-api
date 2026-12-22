import { authenticator } from 'otplib';
import { describe, expect, it } from 'vitest';
import { generateRefreshToken, hashRefreshToken } from '../../src/common/auth/tokens';
import { LOCKOUT_SECONDS, MAX_FAILED_LOGINS } from '../../src/modules/auth/auth.service';
import { ApiClient, loginAs, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import { TEST_PASSWORD, createOrganization, createUserWithRole } from '../helpers/factories';

const ME = '/api/v1/auth/me';
const REFRESH = '/api/v1/auth/refresh';
const VERIFY = '/api/v1/auth/mfa/verify';

const errorCode = (response: { body: unknown }) => (response.body as ErrorBody).error.code;

/** A client that holds nothing but a CSRF token and the given refresh token. */
async function clientWithRefreshToken(token: string): Promise<ApiClient> {
  const client = new ApiClient();
  await client.fetchCsrf();
  client.setCookie('cctv_rt', token, '/api/v1/auth');
  return client;
}

async function enrol(client: ApiClient): Promise<string> {
  const setup = await client.post('/api/v1/auth/mfa/setup').expect(200);
  const { secret } = (setup.body as { data: { secret: string } }).data;
  await client.post('/api/v1/auth/mfa/enable', { code: authenticator.generate(secret) }).expect(204);
  return secret;
}

/** Password step of a login for an MFA user: returns the challenge token. */
async function passwordStep(client: ApiClient, email: string): Promise<string> {
  const response = await client.login(email);
  expect(response.status).toBe(200);
  return (response.body as { data: { mfaToken: string } }).data.mfaToken;
}

describe('refresh-token re-use, any generation', () => {
  it('a token superseded several rotations ago ends the session for everyone holding it', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const victim = await loginAs(user);
    const stolen = victim.cookie('cctv_rt') as string;

    const thief = await clientWithRefreshToken(stolen);
    await thief.post(REFRESH).expect(200);
    await thief.post(REFRESH).expect(200);
    await thief.post(REFRESH).expect(200);
    await thief.get(ME).expect(200);

    // Three generations old: neither the current nor the previous hash.
    const replay = await victim.post(REFRESH).expect(401);
    expect(errorCode(replay)).toBe('SESSION_REVOKED');

    const session = await prisma.session.findUniqueOrThrow({ where: { id: victim.sessionId! } });
    expect(session.revokedAt).not.toBeNull();
    expect(session.revokedReason).toBe('refresh_token_reuse');
    expect(errorCode(await thief.get(ME).expect(401))).toBe('SESSION_REVOKED');
    expect(errorCode(await thief.post(REFRESH).expect(401))).toBe('SESSION_REVOKED');

    const [audit] = await auditRows(org.organization.id, 'auth.refresh_reuse_detected');
    expect(audit).toMatchObject({ actorUserId: user.id, entityType: 'session', entityId: victim.sessionId });

    // Presenting it again changes nothing and writes no second audit row.
    const again = await clientWithRefreshToken(stolen);
    expect(errorCode(await again.post(REFRESH).expect(401))).toBe('SESSION_REVOKED');
    expect(await auditRows(org.organization.id, 'auth.refresh_reuse_detected')).toHaveLength(1);
  });

  it('only a token this API issued for the session can end it', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const owner = await loginAs(user);
    const sessionId = owner.sessionId as string;
    await owner.post(REFRESH).expect(200);
    await owner.post(REFRESH).expect(200);

    const issued = owner.cookie('cctv_rt') as string;
    const [, nonce, mac] = issued.split('.') as [string, string, string];
    const forgeries = [
      `${sessionId}.${nonce}x.${mac}`, // random part changed
      `${sessionId}.${nonce}.${'0'.repeat(64)}`, // MAC replaced
      `${sessionId}.${nonce}`, // MAC missing
      sessionId, // the bare session id, which is not a secret
      'A'.repeat(43), // a token in the format used before the session id was embedded
    ];
    for (const forged of forgeries) {
      const attacker = await clientWithRefreshToken(forged);
      expect(errorCode(await attacker.post(REFRESH).expect(401)), forged).toBe('UNAUTHENTICATED');
    }

    const session = await prisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(session.revokedAt).toBeNull();
    await owner.post(REFRESH).expect(200);
    await owner.get(ME).expect(200);
  });

  it('a mismatch on a session that never rotated is a plain 401 and leaves the session alone', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const owner = await loginAs(user);
    const sessionId = owner.sessionId as string;

    // A validly signed token for this session that is not the stored one. Nothing was ever
    // superseded here, so it cannot be a re-used token.
    const other = await clientWithRefreshToken(generateRefreshToken(sessionId));
    expect(errorCode(await other.post(REFRESH).expect(401))).toBe('UNAUTHENTICATED');

    const session = await prisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    expect(session.revokedAt).toBeNull();
    expect(session.refreshTokenHash).toBe(hashRefreshToken(owner.cookie('cctv_rt') as string));
    await owner.post(REFRESH).expect(200);
  });
});

describe('second factor at login is single use', () => {
  it('a code that signed somebody in is refused for a second login in the same time step', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const secret = await enrol(await loginAs(user));

    const first = new ApiClient();
    const firstToken = await passwordStep(first, user.email);
    const code = authenticator.generate(secret);
    await first.post(VERIFY, { mfaToken: firstToken, code }).expect(200);

    // Somebody who saw the code being typed and also knows the password.
    const second = new ApiClient();
    const secondToken = await passwordStep(second, user.email);
    const replay = await second.post(VERIFY, { mfaToken: secondToken, code });
    expect(replay.status).toBe(401);
    expect(errorCode(replay)).toBe('INVALID_CREDENTIALS');
    expect(second.cookie('cctv_at')).toBeUndefined();
    expect(await prisma.session.count({ where: { userId: user.id, revokedAt: null } })).toBe(2); // enrol + first

    // The next time step's code works with the same challenge.
    const next = authenticator.clone({ epoch: Date.now() + 30_000 }).generate(secret);
    await second.post(VERIFY, { mfaToken: secondToken, code: next }).expect(200);
  });

  it('a challenge token that produced a session cannot produce another one', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const secret = await enrol(await loginAs(user));

    const client = new ApiClient();
    const mfaToken = await passwordStep(client, user.email);
    await client.post(VERIFY, { mfaToken, code: authenticator.generate(secret) }).expect(200);

    const thief = new ApiClient();
    await thief.fetchCsrf();
    const next = authenticator.clone({ epoch: Date.now() + 30_000 }).generate(secret);
    const replay = await thief.post(VERIFY, { mfaToken, code: next });
    expect(replay.status).toBe(401);
    expect(thief.cookie('cctv_at')).toBeUndefined();
    await thief.get(ME).expect(401);
  });

  it('a wrong code does not use up the challenge', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const secret = await enrol(await loginAs(user));

    const client = new ApiClient();
    const mfaToken = await passwordStep(client, user.email);
    const valid = new Set(
      [-30, 0, 30].map((offset) =>
        authenticator.clone({ epoch: Date.now() + offset * 1000 }).generate(secret),
      ),
    );
    const wrong = ['000000', '000001', '000002', '000003'].find(
      (candidate) => !valid.has(candidate),
    ) as string;
    expect((await client.post(VERIFY, { mfaToken, code: wrong })).status).toBe(401);
    await client.post(VERIFY, { mfaToken, code: authenticator.generate(secret) }).expect(200);
  });
});

describe('sign-in attempts', () => {
  it('an address without an account is answered exactly like one with an account', async () => {
    const client = new ApiClient();

    const probe = async (email: string) => {
      const answers: Array<{ status: number; code: string; retryAfter: string | undefined }> = [];
      for (let attempt = 0; attempt <= MAX_FAILED_LOGINS; attempt += 1) {
        const response = await client.login(email, 'wrong-password');
        answers.push({
          status: response.status,
          code: errorCode(response),
          retryAfter: response.headers['retry-after'] as string | undefined,
        });
      }
      return answers;
    };

    // What an existing account answers to the same six wrong passwords (see auth.login.test.ts).
    const invalid = { status: 401, code: 'INVALID_CREDENTIALS', retryAfter: undefined };
    const locked = { status: 423, code: 'ACCOUNT_LOCKED', retryAfter: String(LOCKOUT_SECONDS) };
    const unknown = await probe('nobody.here@example.test');
    expect(unknown.slice(0, 5)).toEqual([invalid, invalid, invalid, invalid, locked]);
    expect(unknown[5]).toMatchObject({ status: 423, code: 'ACCOUNT_LOCKED' });
    expect(Number(unknown[5]?.retryAfter)).toBeGreaterThan(LOCKOUT_SECONDS - 30);

    // The counter is per address, case-insensitively, and creates nothing in the database.
    expect((await client.login('NOBODY.here@example.test', 'wrong-password')).status).toBe(423);
    expect((await client.login('somebody.else@example.test', 'wrong-password')).status).toBe(401);
    expect(await prisma.user.count({ where: { email: 'nobody.here@example.test' } })).toBe(0);
  });

  it('parallel wrong passwords are counted one by one: the lock engages at the fifth', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const client = new ApiClient();
    await client.fetchCsrf();

    const burst = await Promise.all(
      Array.from({ length: MAX_FAILED_LOGINS + 3 }, () => client.login(user.email, 'wrong-password')),
    );
    const statuses = burst.map((response) => response.status).sort();
    expect(statuses).toEqual([401, 401, 401, 401, 423, 423, 423, 423]);

    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.lockedUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(await auditRows(org.organization.id, 'auth.account_locked')).toHaveLength(1);
    expect((await client.login(user.email, TEST_PASSWORD)).status).toBe(423);
  });
});
