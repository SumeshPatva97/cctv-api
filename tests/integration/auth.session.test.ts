import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { hashRefreshToken } from '../../src/common/auth/tokens';
import { REFRESH_REUSE_GRACE_SECONDS } from '../../src/modules/auth/auth.service';
import { ApiClient, loginAs, type ErrorBody } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import { createOrganization, createUserWithRole } from '../helpers/factories';

const ME = '/api/v1/auth/me';
const REFRESH = '/api/v1/auth/refresh';
const LOGOUT = '/api/v1/auth/logout';

const errorCode = (response: { body: unknown }) => (response.body as ErrorBody).error.code;

/** A second "browser" holding the same cookies as `source` at this moment. */
function cloneClient(source: ApiClient): ApiClient {
  const copy = new ApiClient();
  for (const [name, cookie] of source.cookies) copy.setCookie(name, cookie.value, cookie.path);
  return copy;
}

describe('GET /auth/me', () => {
  it('requires an access cookie (401 UNAUTHENTICATED)', async () => {
    const response = await new ApiClient().get(ME).expect(401);
    expect(errorCode(response)).toBe('UNAUTHENTICATED');
  });

  it('rejects a tampered, foreign-signed or expired access token', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = await loginAs(user);
    const valid = client.cookie('cctv_at')!;

    client.setCookie('cctv_at', `${valid.slice(0, -4)}AAAA`);
    expect(errorCode(await client.get(ME).expect(401))).toBe('UNAUTHENTICATED');

    const claims = { sid: client.sessionId, org: user.organizationId };
    const options = { subject: user.id, issuer: 'cctv-api', audience: 'cctv-api:access' } as const;
    client.setCookie(
      'cctv_at',
      jwt.sign(claims, 'some-other-secret-0123456789abcdef', { ...options, expiresIn: 900 }),
    );
    expect(errorCode(await client.get(ME).expect(401))).toBe('UNAUTHENTICATED');

    client.setCookie(
      'cctv_at',
      jwt.sign(claims, process.env.AUTH_ACCESS_SECRET!, { ...options, expiresIn: -10 }),
    );
    expect(errorCode(await client.get(ME).expect(401))).toBe('UNAUTHENTICATED');

    // "alg: none" must never be accepted.
    const unsigned = jwt.sign(claims, '', { ...options, algorithm: 'none', expiresIn: 900 });
    client.setCookie('cctv_at', unsigned);
    expect(errorCode(await client.get(ME).expect(401))).toBe('UNAUTHENTICATED');

    client.setCookie('cctv_at', valid);
    await client.get(ME).expect(200);
  });

  it('rejects a disabled user immediately, even with a still-valid access cookie', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = await loginAs(user);
    await client.get(ME).expect(200);

    // Disabled behind the API's back: the session row is untouched and the JWT is still valid.
    await prisma.user.update({ where: { id: user.id }, data: { status: 'DISABLED' } });

    expect(errorCode(await client.get(ME).expect(401))).toBe('SESSION_REVOKED');
    expect(errorCode(await client.get('/api/v1/sites').expect(401))).toBe('SESSION_REVOKED');
    expect(errorCode(await client.post(REFRESH).expect(401))).toBe('SESSION_REVOKED');
  });

  it('picks up role changes on the very next request (no permission caching)', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = await loginAs(user);
    await client.get('/api/v1/users').expect(200);

    await prisma.userRole.deleteMany({ where: { userId: user.id } });
    await prisma.userRole.create({ data: { userId: user.id, roleId: org.roles.EMPLOYEE.id } });

    expect(errorCode(await client.get('/api/v1/users').expect(403))).toBe('FORBIDDEN');
    const me = await client.get(ME).expect(200);
    expect((me.body as { data: { permissions: string[] } }).data.permissions).toEqual(['attendance:self']);
  });

  it('rejects a revoked session with SESSION_REVOKED and an expired one with UNAUTHENTICATED', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');

    const revoked = await loginAs(user);
    await prisma.session.update({ where: { id: revoked.sessionId! }, data: { revokedAt: new Date() } });
    expect(errorCode(await revoked.get(ME).expect(401))).toBe('SESSION_REVOKED');

    const expired = await loginAs(user);
    await prisma.session.update({
      where: { id: expired.sessionId! },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect(errorCode(await expired.get(ME).expect(401))).toBe('UNAUTHENTICATED');
    expect(errorCode(await expired.post(REFRESH).expect(401))).toBe('UNAUTHENTICATED');
  });

  it('rejects sessions of a suspended organization', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = await loginAs(user);
    await prisma.organization.update({ where: { id: org.organization.id }, data: { status: 'SUSPENDED' } });
    expect(errorCode(await client.get(ME).expect(401))).toBe('SESSION_REVOKED');
  });
});

describe('POST /auth/refresh', () => {
  it('rotates the refresh token and issues a new access cookie', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = new ApiClient();
    expect((await client.login(user.email)).status).toBe(200);

    const oldRefresh = client.cookie('cctv_rt')!;
    const before = await prisma.session.findFirstOrThrow({ where: { userId: user.id } });
    expect(before.refreshTokenHash).toBe(hashRefreshToken(oldRefresh));

    const response = await client.post(REFRESH).expect(200);
    expect((response.body as { data: { user: { id: string } } }).data.user.id).toBe(user.id);

    const newRefresh = client.cookie('cctv_rt')!;
    expect(newRefresh).not.toBe(oldRefresh);
    const after = await prisma.session.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.refreshTokenHash).toBe(hashRefreshToken(newRefresh));
    expect(after.previousRefreshTokenHash).toBe(hashRefreshToken(oldRefresh));
    expect(after.expiresAt.getTime()).toBeGreaterThanOrEqual(before.expiresAt.getTime());

    await client.get(ME).expect(200);
    // The rotated token keeps working for the next rotation.
    await client.post(REFRESH).expect(200);
    expect(client.cookie('cctv_rt')).not.toBe(newRefresh);
  });

  it('fails without a refresh cookie or with an unknown token (401 UNAUTHENTICATED)', async () => {
    const client = new ApiClient();
    await client.fetchCsrf();
    expect(errorCode(await client.post(REFRESH).expect(401))).toBe('UNAUTHENTICATED');

    client.setCookie('cctv_rt', 'totally-made-up-token', '/api/v1/auth');
    expect(errorCode(await client.post(REFRESH).expect(401))).toBe('UNAUTHENTICATED');
  });

  it('detects re-use of a rotated refresh token and revokes the session (SESSION_REVOKED)', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const victim = await loginAs(user);
    const thief = cloneClient(victim); // holds the soon-to-be-rotated refresh token

    await victim.post(REFRESH).expect(200);
    // Move the rotation outside the grace window.
    await prisma.session.update({
      where: { id: victim.sessionId! },
      data: { lastUsedAt: new Date(Date.now() - (REFRESH_REUSE_GRACE_SECONDS + 1) * 1000) },
    });

    const replay = await thief.post(REFRESH).expect(401);
    expect(errorCode(replay)).toBe('SESSION_REVOKED');
    // The failed refresh clears the auth cookies.
    expect(thief.cookie('cctv_rt')).toBeUndefined();
    expect(thief.cookie('cctv_at')).toBeUndefined();

    const session = await prisma.session.findUniqueOrThrow({ where: { id: victim.sessionId! } });
    expect(session.revokedAt).not.toBeNull();
    expect(session.revokedReason).toBe('refresh_token_reuse');

    // The legitimate holder is logged out too: both the new refresh token and the access cookie are dead.
    expect(errorCode(await victim.get(ME).expect(401))).toBe('SESSION_REVOKED');
    expect(errorCode(await victim.post(REFRESH).expect(401))).toBe('SESSION_REVOKED');

    const [audit] = await auditRows(org.organization.id, 'auth.refresh_reuse_detected');
    expect(audit).toMatchObject({ actorUserId: user.id, entityType: 'session', entityId: victim.sessionId });
  });

  it('tolerates the previous token inside the grace window without rotating again', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const tabA = await loginAs(user);
    const tabB = cloneClient(tabA);

    await tabA.post(REFRESH).expect(200);
    const rotatedHash = (await prisma.session.findUniqueOrThrow({ where: { id: tabA.sessionId! } }))
      .refreshTokenHash;

    // Tab B refreshes a moment later with the token tab A has just rotated away.
    const response = await tabB.post(REFRESH).expect(200);
    const setCookies = (response.headers['set-cookie'] as unknown as string[]) ?? [];
    expect(setCookies.some((line) => line.startsWith('cctv_at='))).toBe(true);
    expect(setCookies.some((line) => line.startsWith('cctv_rt='))).toBe(false);

    const session = await prisma.session.findUniqueOrThrow({ where: { id: tabA.sessionId! } });
    expect(session.revokedAt).toBeNull();
    expect(session.refreshTokenHash).toBe(rotatedHash);
    await tabB.get(ME).expect(200);
    await tabA.post(REFRESH).expect(200);
  });

  it('lets exactly one of two simultaneous refreshes rotate; neither kills the session', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const tabA = await loginAs(user);
    const tabB = cloneClient(tabA);

    const [a, b] = await Promise.all([tabA.post(REFRESH), tabB.post(REFRESH)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);

    const rotations = [a, b].filter((response) =>
      ((response.headers['set-cookie'] as unknown as string[]) ?? []).some((line) =>
        line.startsWith('cctv_rt='),
      ),
    );
    expect(rotations).toHaveLength(1);
    const session = await prisma.session.findUniqueOrThrow({ where: { id: tabA.sessionId! } });
    expect(session.revokedAt).toBeNull();
  });
});

describe('POST /auth/logout', () => {
  it('revokes the session, clears the cookies and writes an audit row', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = await loginAs(user);
    const stolen = cloneClient(client);

    const response = await client.post(LOGOUT).expect(204);
    expect(response.text).toBe('');
    expect(client.cookie('cctv_at')).toBeUndefined();
    expect(client.cookie('cctv_rt')).toBeUndefined();

    const session = await prisma.session.findUniqueOrThrow({ where: { id: client.sessionId! } });
    expect(session.revokedAt).not.toBeNull();
    expect(session.revokedReason).toBe('logout');

    // Copies of the old cookies are useless afterwards.
    expect(errorCode(await stolen.get(ME).expect(401))).toBe('SESSION_REVOKED');
    expect(errorCode(await stolen.post(REFRESH).expect(401))).toBe('SESSION_REVOKED');

    const [audit] = await auditRows(org.organization.id, 'auth.logout');
    expect(audit).toMatchObject({ actorUserId: user.id, entityType: 'session', entityId: client.sessionId });
  });

  it('works with only the refresh cookie (access cookie already expired)', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const client = await loginAs(user);
    client.cookies.delete('cctv_at');

    await client.post(LOGOUT).expect(204);
    const session = await prisma.session.findUniqueOrThrow({ where: { id: client.sessionId! } });
    expect(session.revokedAt).not.toBeNull();
  });

  it('answers 401 when there is no session at all', async () => {
    const client = new ApiClient();
    await client.fetchCsrf();
    expect(errorCode(await client.post(LOGOUT).expect(401))).toBe('UNAUTHENTICATED');
  });

  it('only ends the session it was called on', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const laptop = await loginAs(user);
    const phone = await loginAs(user);

    await laptop.post(LOGOUT).expect(204);
    await phone.get(ME).expect(200);
  });
});
