import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { hashPassword, verifyDummyPassword, verifyPassword } from '../../src/common/auth/password';
import {
  generateRefreshToken,
  hashRefreshToken,
  isValidCsrfToken,
  issueCsrfToken,
  refreshTokenSession,
  signAccessToken,
  signMfaToken,
  verifyAccessToken,
  verifyMfaToken,
} from '../../src/common/auth/tokens';
import { canonicalJson, safeEqual, sha256Hex } from '../../src/common/crypto/hash';
import { SecretBoxError, createSecretBox, secretBox } from '../../src/common/crypto/secret-box';

const keys = new Map([
  [1, randomBytes(32)],
  [2, randomBytes(32)],
]);

describe('secretBox (AES-256-GCM, versioned keys)', () => {
  it('round-trips and uses the documented envelope base64(iv[12] || tag[16] || ciphertext)', () => {
    const box = createSecretBox(keys, 2);
    const plaintext = JSON.stringify({
      username: 'admin',
      password: 'p@ss/word?',
      path: '/Streaming/Channels/101',
    });
    const { ciphertext, keyVersion } = box.encrypt(plaintext);

    expect(keyVersion).toBe(2);
    expect(ciphertext).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(Buffer.from(ciphertext, 'base64')).toHaveLength(12 + 16 + Buffer.byteLength(plaintext));
    expect(ciphertext).not.toContain('admin');
    expect(box.decrypt(ciphertext, keyVersion)).toBe(plaintext);
  });

  it('uses a fresh IV for every encryption', () => {
    const box = createSecretBox(keys, 1);
    const a = box.encrypt('same plaintext');
    const b = box.encrypt('same plaintext');
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(box.decrypt(a.ciphertext, 1)).toBe(box.decrypt(b.ciphertext, 1));
  });

  it('keeps old key versions readable after rotation', () => {
    const before = createSecretBox(keys, 1);
    const after = createSecretBox(keys, 2);
    const old = before.encrypt('rtsp-password');
    expect(after.decrypt(old.ciphertext, old.keyVersion)).toBe('rtsp-password');
    expect(after.needsRotation(old.keyVersion)).toBe(true);
    expect(after.needsRotation(after.encrypt('x').keyVersion)).toBe(false);
  });

  it('fails closed on tampering, a wrong key, a wrong version or malformed input', () => {
    const box = createSecretBox(keys, 1);
    const { ciphertext } = box.encrypt('sensitive');
    const bytes = Buffer.from(ciphertext, 'base64');

    for (const index of [0, 12, bytes.length - 1]) {
      const tampered = Buffer.from(bytes);
      tampered[index] = tampered[index]! ^ 0x01;
      expect(() => box.decrypt(tampered.toString('base64'), 1)).toThrow(SecretBoxError);
    }
    expect(() => box.decrypt(ciphertext, 2)).toThrow('Ciphertext could not be decrypted');
    expect(() => box.decrypt(ciphertext, 9)).toThrow('Encryption key version 9 is not configured');
    expect(() => box.decrypt('', 1)).toThrow('Ciphertext is malformed');
    expect(() => box.decrypt('AAAA', 1)).toThrow('Ciphertext is malformed');
    expect(() => createSecretBox(new Map([[1, randomBytes(16)]]), 1).encrypt('x')).toThrow(
      'must be 32 bytes',
    );
  });

  it('binds ciphertexts to their owner through additional authenticated data', () => {
    const box = createSecretBox(keys, 1);
    const { ciphertext } = box.encrypt('totp-secret', { aad: 'user-mfa:alice' });
    expect(box.decrypt(ciphertext, 1, { aad: 'user-mfa:alice' })).toBe('totp-secret');
    expect(() => box.decrypt(ciphertext, 1, { aad: 'user-mfa:bob' })).toThrow(SecretBoxError);
    expect(() => box.decrypt(ciphertext, 1)).toThrow(SecretBoxError);
  });

  it('offers a single-string form "v<version>:<ciphertext>" for columns without key_version', () => {
    const box = createSecretBox(keys, 2);
    const stored = box.encryptToString('JBSWY3DPEHPK3PXP');
    expect(stored).toMatch(/^v2:[A-Za-z0-9+/]+=*$/);
    expect(box.decryptString(stored)).toBe('JBSWY3DPEHPK3PXP');
    expect(() => box.decryptString('JBSWY3DPEHPK3PXP')).toThrow('Ciphertext is malformed');
  });

  it('the process-wide box uses the configured active key version', () => {
    const encrypted = secretBox.encrypt('héllo wörld ✓');
    expect(encrypted.keyVersion).toBe(Number(process.env.ENCRYPTION_ACTIVE_KEY_VERSION));
    expect(secretBox.decrypt(encrypted.ciphertext, encrypted.keyVersion)).toBe('héllo wörld ✓');
  });
});

describe('passwords (Argon2id)', () => {
  it('hashes with Argon2id and verifies', async () => {
    const hash = await hashPassword('correct horse battery staple');
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyPassword(hash, 'correct horse battery staple')).toBe(true);
    expect(await verifyPassword(hash, 'Correct horse battery staple')).toBe(false);
    expect(await hashPassword('correct horse battery staple')).not.toBe(hash); // salted
  });

  it('never throws on malformed hashes', async () => {
    expect(await verifyPassword('not-a-hash', 'x')).toBe(false);
    expect(await verifyPassword('', 'x')).toBe(false);
    await expect(verifyDummyPassword('anything')).resolves.toBeUndefined();
  });
});

describe('tokens', () => {
  const claims = { userId: 'user-1', sessionId: 'session-1', organizationId: 'org-1' };

  it('access tokens round-trip and are not interchangeable with MFA tokens', () => {
    const access = signAccessToken(claims);
    expect(verifyAccessToken(access)).toEqual(claims);
    expect(verifyMfaToken(access)).toBeNull();

    const mfa = signMfaToken('user-1');
    expect(verifyMfaToken(mfa)).toEqual({ userId: 'user-1', tokenId: expect.any(String) });
    // Every MFA token has its own id — that is what lets the verify step accept it only once.
    expect(verifyMfaToken(signMfaToken('user-1'))?.tokenId).not.toBe(verifyMfaToken(mfa)?.tokenId);
    expect(verifyAccessToken(mfa)).toBeNull();

    expect(verifyAccessToken('garbage')).toBeNull();
    expect(verifyAccessToken(`${access}x`)).toBeNull();
  });

  it('refresh tokens are opaque, high-entropy and stored only as a keyed hash', () => {
    const sessionId = '0b0f7a52-6d0e-4a55-9d5e-6f1f4d1f2a10';
    const token = generateRefreshToken(sessionId);
    expect(token).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}\.[0-9a-f]{64}$/);
    expect(generateRefreshToken(sessionId)).not.toBe(token);
    const hash = hashRefreshToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashRefreshToken(token)).toBe(hash);
    // Keyed (HMAC), i.e. not the plain SHA-256 an attacker with a database dump could precompute.
    expect(hash).not.toBe(sha256Hex(token));
  });

  it('a refresh token names its session only when its MAC is intact', () => {
    const sessionId = '0b0f7a52-6d0e-4a55-9d5e-6f1f4d1f2a10';
    const other = '7c1b3f0e-2a44-4b0c-8f63-0a5d7e9b1c22';
    const token = generateRefreshToken(sessionId);
    expect(refreshTokenSession(token)).toBe(sessionId);

    const [, nonce, mac] = token.split('.');
    // Re-pointing a token at another session, or changing its random part, breaks the MAC.
    expect(refreshTokenSession(`${other}.${nonce}.${mac}`)).toBeNull();
    expect(refreshTokenSession(`${sessionId}.${nonce}x.${mac}`)).toBeNull();
    expect(refreshTokenSession(`${sessionId}.${nonce}.${'0'.repeat(64)}`)).toBeNull();
    // Tokens in the old opaque format, and garbage, name no session.
    expect(refreshTokenSession('A'.repeat(43))).toBeNull();
    expect(refreshTokenSession('')).toBeNull();
    expect(refreshTokenSession('a.b.c.d')).toBeNull();
  });

  it('CSRF tokens are signed', () => {
    const token = issueCsrfToken();
    expect(isValidCsrfToken(token)).toBe(true);
    expect(issueCsrfToken()).not.toBe(token);
    const [nonce, signature] = token.split('.') as [string, string];
    expect(isValidCsrfToken(`${nonce}x.${signature}`)).toBe(false);
    expect(isValidCsrfToken(`${nonce}.${'0'.repeat(64)}`)).toBe(false);
    for (const bad of ['', 'no-dot', '.sig', undefined, null, 42, 'x'.repeat(300)]) {
      expect(isValidCsrfToken(bad)).toBe(false);
    }
  });
});

describe('hash helpers', () => {
  it('canonicalJson is independent of key order but sensitive to values and array order', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: null } })).toBe(
      canonicalJson({ a: { c: null, d: [1, 2] }, b: 1 }),
    );
    expect(canonicalJson({ a: [1, 2] })).not.toBe(canonicalJson({ a: [2, 1] }));
    expect(canonicalJson({ a: 1 })).not.toBe(canonicalJson({ a: '1' }));
    expect(canonicalJson(undefined)).toBe('null');
  });

  it('safeEqual compares in constant time and handles different lengths', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', '')).toBe(true);
  });
});
