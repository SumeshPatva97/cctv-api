import { createHmac, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { authenticator } from 'otplib';
import { beforeEach, describe, expect, it } from 'vitest';
import { ACCESS_COOKIE, CSRF_COOKIE, REFRESH_COOKIE } from '../../src/common/auth/cookies';
import { hashRefreshToken } from '../../src/common/auth/tokens';
import { SecretBoxError, createSecretBox, secretBox } from '../../src/common/crypto/secret-box';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import { config, loadConfig } from '../../src/config';
import { openCameraSecret, sealCameraSecret } from '../../src/modules/cameras/camera-secret';
import { ApiClient, loginAs, type ErrorBody } from '../helpers/api';
import { prisma, truncateAllTables } from '../helpers/db';
import { createOrganization, createUserWithRole } from '../helpers/factories';

/**
 * Security review — secret rotation paths (docs/ops/SECRETS-ROTATION.md is written from what
 * these tests prove).
 *
 * The test environment (vitest.config.mts) runs exactly the "mid-rotation" state:
 * ENCRYPTION_KEY_V1 and ENCRYPTION_KEY_V2 are both configured and V2 is active.
 */

const errorCode = (response: { body: unknown }) => (response.body as Partial<ErrorBody>).error?.code;
const key = () => randomBytes(32).toString('base64');
const secret = () => randomBytes(48).toString('base64url');

const baseEnv = (overrides: Record<string, string | undefined>): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production',
  APP_ORIGIN: 'https://app.example.com',
  DATABASE_URL: 'postgresql://app:app@localhost:5433/cctv_crm_ops_test',
  AUTH_ACCESS_SECRET: secret(),
  AUTH_REFRESH_SECRET: secret(),
  COOKIE_SECURE: 'true',
  TRUST_PROXY: '1',
  ...overrides,
});

beforeEach(async () => {
  await truncateAllTables();
  await resetRateLimiters();
});

describe('ENCRYPTION_KEY_V<n> rotation (secretBox)', () => {
  it('config: adding V2 makes it the active version; V1 stays loaded; the active version can be pinned', () => {
    const v1 = key();
    const v2 = key();
    const before = loadConfig(baseEnv({ ENCRYPTION_KEY_V1: v1 }));
    expect(before.ENCRYPTION_ACTIVE_KEY_VERSION).toBe(1);

    const during = loadConfig(baseEnv({ ENCRYPTION_KEY_V1: v1, ENCRYPTION_KEY_V2: v2 }));
    expect(during.ENCRYPTION_ACTIVE_KEY_VERSION).toBe(2);
    expect([...during.ENCRYPTION_KEYS.keys()].sort()).toEqual([1, 2]);

    // Staged roll-out: ship the new key everywhere first, switch writers afterwards.
    const staged = loadConfig(
      baseEnv({ ENCRYPTION_KEY_V1: v1, ENCRYPTION_KEY_V2: v2, ENCRYPTION_ACTIVE_KEY_VERSION: '1' }),
    );
    expect(staged.ENCRYPTION_ACTIVE_KEY_VERSION).toBe(1);

    // Removing V1 boots fine — the configuration cannot know that rows still depend on it.
    const after = loadConfig(baseEnv({ ENCRYPTION_KEY_V2: v2 }));
    expect([...after.ENCRYPTION_KEYS.keys()]).toEqual([2]);
    expect(() => loadConfig(baseEnv({ ENCRYPTION_KEY_V2: v2, ENCRYPTION_ACTIVE_KEY_VERSION: '1' }))).toThrow(
      /ENCRYPTION_KEY_V1 is not defined/,
    );
  });

  it('old ciphertexts stay readable, new writes use the active key, and dropping the old key breaks old rows', () => {
    const keys = new Map([
      [1, randomBytes(32)],
      [2, randomBytes(32)],
    ]);
    const before = createSecretBox(keys, 1);
    const during = createSecretBox(keys, 2);
    const after = createSecretBox(new Map([[2, keys.get(2) as Buffer]]), 2);

    const oldColumn = before.encrypt('rtsp-password', { aad: 'camera:1' }); // camera_secrets style
    const oldInline = before.encryptToString('TOTPSECRET', { aad: 'user-mfa:1' }); // users.mfa_secret_encrypted
    expect(oldColumn.keyVersion).toBe(1);
    expect(oldInline.startsWith('v1:')).toBe(true);

    // During the rotation both generations decrypt; only old ones are flagged.
    expect(during.decrypt(oldColumn.ciphertext, oldColumn.keyVersion, { aad: 'camera:1' })).toBe(
      'rtsp-password',
    );
    expect(during.decryptString(oldInline, { aad: 'user-mfa:1' })).toBe('TOTPSECRET');
    expect(during.needsRotation(oldColumn.keyVersion)).toBe(true);
    const fresh = during.encrypt('rtsp-password', { aad: 'camera:1' });
    expect(fresh.keyVersion).toBe(2);
    expect(during.encryptToString('TOTPSECRET').startsWith('v2:')).toBe(true);
    expect(during.needsRotation(fresh.keyVersion)).toBe(false);

    // Re-encryption = decrypt with the old version + encrypt with the active one (same AAD).
    const reEncrypted = during.encrypt(during.decrypt(oldColumn.ciphertext, 1, { aad: 'camera:1' }), {
      aad: 'camera:1',
    });
    expect(after.decrypt(reEncrypted.ciphertext, reEncrypted.keyVersion, { aad: 'camera:1' })).toBe(
      'rtsp-password',
    );

    // After V1 is removed, anything not re-encrypted is lost.
    expect(() => after.decrypt(oldColumn.ciphertext, oldColumn.keyVersion, { aad: 'camera:1' })).toThrow(
      'Encryption key version 1 is not configured',
    );
    expect(() => after.decryptString(oldInline, { aad: 'user-mfa:1' })).toThrow(SecretBoxError);
  });

  it('runtime: a camera secret stored under V1 is still opened while V2 is active; a re-seal writes V2', () => {
    expect(config.ENCRYPTION_ACTIVE_KEY_VERSION).toBe(2);
    const cameraId = '11111111-1111-4111-8111-111111111111';
    const v1Box = createSecretBox(config.ENCRYPTION_KEYS, 1);
    const plaintext = JSON.stringify({ path: '/Streaming/Channels/101', username: 'admin', password: 'pw' });
    const legacy = {
      encryptedConfig: `c1.${v1Box.encrypt(plaintext, { aad: `camera:${cameraId}` }).ciphertext}`,
      keyVersion: 1,
    };

    const opened = openCameraSecret(cameraId, legacy);
    expect(opened).toEqual({ path: '/Streaming/Channels/101', username: 'admin', password: 'pw' });
    expect(secretBox.needsRotation(legacy.keyVersion)).toBe(true);

    const resealed = sealCameraSecret(cameraId, opened);
    expect(resealed.keyVersion).toBe(2);
    expect(openCameraSecret(cameraId, resealed)).toEqual(opened);
  });

  it('runtime: an MFA secret stored under V1 keeps working at login and is NOT re-encrypted lazily', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'ADMIN');
    const totpSecret = authenticator.generateSecret(20);
    const v1Box = createSecretBox(config.ENCRYPTION_KEYS, 1);
    const legacy = v1Box.encryptToString(totpSecret, { aad: `user-mfa:${user.id}` });
    await prisma.user.update({
      where: { id: user.id },
      data: { mfaEnabled: true, mfaSecretEncrypted: legacy },
    });

    const client = new ApiClient();
    const step1 = await client.login(user.email);
    const { mfaToken } = (step1.body as { data: { mfaToken: string } }).data;
    await client
      .post('/api/v1/auth/mfa/verify', { mfaToken, code: authenticator.generate(totpSecret) })
      .expect(200);

    // No lazy migration exists: the row is byte-for-byte what it was (still "v1:…").
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.mfaSecretEncrypted).toBe(legacy);
    // Nothing in src/ calls secretBox.needsRotation — re-encryption needs an operator script.
  });
});

describe('AUTH_ACCESS_SECRET / AUTH_REFRESH_SECRET rotation (no dual-key support)', () => {
  it('tokens signed with a previous access secret are rejected; the session itself survives via refresh', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const client = await loginAs(user);

    // What the browser still holds right after AUTH_ACCESS_SECRET was replaced.
    const oldSecret = secret();
    const staleAccess = jwt.sign({ sid: client.sessionId, org: user.organizationId }, oldSecret, {
      algorithm: 'HS256',
      subject: user.id,
      issuer: 'cctv-api',
      audience: 'cctv-api:access',
      expiresIn: 900,
    });
    const nonce = randomBytes(24).toString('base64url');
    const staleCsrf = `${nonce}.${createHmac('sha256', oldSecret).update(`csrf:${nonce}`).digest('hex')}`;
    const freshCsrf = client.cookie(CSRF_COOKIE) as string;

    client.setCookie(ACCESS_COOKIE, staleAccess);
    expect(errorCode(await client.get('/api/v1/auth/me').expect(401))).toBe('UNAUTHENTICATED');

    // The CSRF token is signed with the same secret: mutations fail until GET /auth/csrf re-issues it.
    client.setCookie(CSRF_COOKIE, staleCsrf);
    expect(errorCode(await client.post('/api/v1/auth/refresh').expect(403))).toBe('CSRF_FAILED');
    const reissued = await client.fetchCsrf();
    expect(reissued).not.toBe(staleCsrf);
    expect(reissued).not.toBe(freshCsrf);

    // The refresh token does not depend on the access secret: one refresh restores the session.
    await client.post('/api/v1/auth/refresh').expect(200);
    await client.get('/api/v1/auth/me').expect(200);
  });

  it('refresh tokens hashed with a previous refresh secret no longer match: every user must sign in again', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const client = await loginAs(user);
    const token = client.cookie(REFRESH_COOKIE) as string;

    // Simulate "AUTH_REFRESH_SECRET was replaced": the stored hash was made with the old secret.
    const hashUnderOldSecret = createHmac('sha256', secret()).update(token).digest('hex');
    expect(hashUnderOldSecret).not.toBe(hashRefreshToken(token));
    await prisma.session.update({
      where: { id: client.sessionId as string },
      data: { refreshTokenHash: hashUnderOldSecret },
    });

    expect(errorCode(await client.post('/api/v1/auth/refresh').expect(401))).toBe('UNAUTHENTICATED');
    // The row is NOT revoked by this — an access cookie issued before the rotation keeps working
    // until it expires (≤ 15 min) unless AUTH_ACCESS_SECRET is rotated too or sessions are revoked.
    const session = await prisma.session.findUniqueOrThrow({ where: { id: client.sessionId as string } });
    expect(session.revokedAt).toBeNull();
  });

  it('revoking the session rows is the immediate, secret-independent kill switch', async () => {
    const org = await createOrganization();
    const user = await createUserWithRole(org, 'EMPLOYEE');
    const client = await loginAs(user);
    await client.get('/api/v1/auth/me').expect(200);

    await prisma.session.updateMany({
      where: { revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'secret_rotation' },
    });
    expect(errorCode(await client.get('/api/v1/auth/me').expect(401))).toBe('SESSION_REVOKED');
    expect(errorCode(await client.post('/api/v1/auth/refresh').expect(401))).toBe('SESSION_REVOKED');
  });
});
