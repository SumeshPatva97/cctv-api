import { secretBox } from '../../common/crypto';

/**
 * The secret part of a camera: RTSP path and credentials. It lives ONLY in
 * `camera_secrets.encrypted_config` (AES-256-GCM via secretBox, AAD = `camera:<id>` so a
 * ciphertext cannot be moved to another camera) and is decrypted in exactly two situations:
 * building the gateway source URL (provisioning / connection probe) and merging a PATCH.
 * It is never returned by an endpoint, never audited, never logged and never emitted.
 *
 * Column format: `<header>.<secretBox envelope>` where the header is a NON-secret marker:
 *   `c1` = a username and/or password is stored, `c0` = none.
 * The marker lets list/detail answer `connection.hasCredentials` with a WHERE on the prefix,
 * without selecting or decrypting any secret (there is no column for that flag — see the note
 * in docs/STREAMING.md §17). A missing/unknown header is read as "no credentials".
 */

export type CameraSecretConfig = {
  /** RTSP path as entered, starting with "/". */
  path: string;
  username: string | null;
  password: string | null;
};

export const HAS_CREDENTIALS_PREFIX = 'c1.';
const NO_CREDENTIALS_PREFIX = 'c0.';

const aadFor = (cameraId: string) => `camera:${cameraId}`;

export function hasCredentials(config: Pick<CameraSecretConfig, 'username' | 'password'>): boolean {
  return Boolean(config.username) || Boolean(config.password);
}

export function sealCameraSecret(
  cameraId: string,
  config: CameraSecretConfig,
): { encryptedConfig: string; keyVersion: number } {
  const normalized: CameraSecretConfig = {
    path: config.path,
    username: config.username ? config.username : null,
    password: config.password ? config.password : null,
  };
  const { ciphertext, keyVersion } = secretBox.encrypt(JSON.stringify(normalized), { aad: aadFor(cameraId) });
  const prefix = hasCredentials(normalized) ? HAS_CREDENTIALS_PREFIX : NO_CREDENTIALS_PREFIX;
  return { encryptedConfig: `${prefix}${ciphertext}`, keyVersion };
}

/** Thrown when a stored secret cannot be used. Carries no secret material. */
export class CameraSecretError extends Error {
  constructor() {
    super('camera secret is missing or unreadable');
    this.name = 'CameraSecretError';
  }
}

export function openCameraSecret(
  cameraId: string,
  stored: { encryptedConfig: string; keyVersion: number } | null | undefined,
): CameraSecretConfig {
  if (!stored) throw new CameraSecretError();
  const separator = stored.encryptedConfig.indexOf('.');
  const envelope = separator === -1 ? stored.encryptedConfig : stored.encryptedConfig.slice(separator + 1);
  try {
    const parsed = JSON.parse(secretBox.decrypt(envelope, stored.keyVersion, { aad: aadFor(cameraId) })) as {
      path?: unknown;
      username?: unknown;
      password?: unknown;
    };
    if (typeof parsed.path !== 'string' || !parsed.path.startsWith('/')) throw new CameraSecretError();
    return {
      path: parsed.path,
      username: typeof parsed.username === 'string' && parsed.username !== '' ? parsed.username : null,
      password: typeof parsed.password === 'string' && parsed.password !== '' ? parsed.password : null,
    };
  } catch {
    // Never surface decryption details or plaintext fragments.
    throw new CameraSecretError();
  }
}
