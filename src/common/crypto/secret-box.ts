import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { config } from '../../config';

/**
 * Authenticated encryption for secrets at rest (camera credentials, TOTP secrets).
 *
 * Envelope format (see prisma/schema.prisma → CameraSecret.encryptedConfig):
 *   ciphertext = base64( iv[12] || authTag[16] || AES-256-GCM(plaintext) )
 * The key version is stored next to the ciphertext (`key_version` column), or — for columns
 * without a version column, e.g. users.mfa_secret_encrypted — inline as "v<version>:<ciphertext>".
 *
 * Keys come from ENCRYPTION_KEY_V<n>; new data is written with ENCRYPTION_ACTIVE_KEY_VERSION and
 * old versions stay readable until re-encrypted (`needsRotation`).
 */

const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const ALGORITHM = 'aes-256-gcm';

export type EncryptedSecret = { ciphertext: string; keyVersion: number };

export type SecretBoxOptions = {
  /** Additional authenticated data binding the ciphertext to its owner (e.g. `camera:<id>`). */
  aad?: string;
};

export class SecretBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretBoxError';
  }
}

export type SecretBox = ReturnType<typeof createSecretBox>;

export function createSecretBox(keys: ReadonlyMap<number, Buffer>, activeKeyVersion: number) {
  const keyFor = (version: number): Buffer => {
    const key = keys.get(version);
    if (!key) throw new SecretBoxError(`Encryption key version ${version} is not configured`);
    if (key.length !== 32) throw new SecretBoxError(`Encryption key version ${version} must be 32 bytes`);
    return key;
  };

  function encrypt(plaintext: string, options: SecretBoxOptions = {}): EncryptedSecret {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv(ALGORITHM, keyFor(activeKeyVersion), iv, { authTagLength: TAG_LENGTH });
    if (options.aad !== undefined) cipher.setAAD(Buffer.from(options.aad, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const envelope = Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    return { ciphertext: envelope.toString('base64'), keyVersion: activeKeyVersion };
  }

  function decrypt(ciphertext: string, keyVersion: number, options: SecretBoxOptions = {}): string {
    const envelope = Buffer.from(ciphertext, 'base64');
    if (envelope.length < IV_LENGTH + TAG_LENGTH) throw new SecretBoxError('Ciphertext is malformed');
    const iv = envelope.subarray(0, IV_LENGTH);
    const tag = envelope.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH);
    const data = envelope.subarray(IV_LENGTH + TAG_LENGTH);
    try {
      const decipher = createDecipheriv(ALGORITHM, keyFor(keyVersion), iv, { authTagLength: TAG_LENGTH });
      if (options.aad !== undefined) decipher.setAAD(Buffer.from(options.aad, 'utf8'));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch (error) {
      if (error instanceof SecretBoxError) throw error;
      // Never surface the underlying OpenSSL message or any key material.
      throw new SecretBoxError('Ciphertext could not be decrypted');
    }
  }

  /** Single-string form "v<version>:<ciphertext>" for columns that have no key_version column. */
  function encryptToString(plaintext: string, options: SecretBoxOptions = {}): string {
    const { ciphertext, keyVersion } = encrypt(plaintext, options);
    return `v${keyVersion}:${ciphertext}`;
  }

  function decryptString(value: string, options: SecretBoxOptions = {}): string {
    const match = /^v(\d+):(.+)$/s.exec(value);
    if (!match) throw new SecretBoxError('Ciphertext is malformed');
    return decrypt(match[2] as string, Number(match[1]), options);
  }

  /** True when a stored secret should be re-encrypted with the active key. */
  function needsRotation(keyVersion: number): boolean {
    return keyVersion !== activeKeyVersion;
  }

  return { encrypt, decrypt, encryptToString, decryptString, needsRotation, activeKeyVersion };
}

/** Process-wide secret box bound to the configured keys. */
export const secretBox = createSecretBox(config.ENCRYPTION_KEYS, config.ENCRYPTION_ACTIVE_KEY_VERSION);
