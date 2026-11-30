import { hmacSha256Hex } from '../../common/crypto';
import { config, type IceServer } from '../../config';
import type { ProbeOptions } from './connection-probe';
import { GatewayError } from './errors';
import { MediaMtxGateway } from './mediamtx-gateway';
import { createTargetPolicy, type TargetPolicy } from './target-policy';
import type { StreamingGateway } from './types';

/**
 * Everything the camera and streaming modules need from the outside world, in one swappable
 * object: the gateway client, the SSRF policy and the streaming settings. Built from `config`
 * once; tests replace parts of it with `overrideStreaming()` (config itself is frozen).
 *
 * Credentials (docs/STREAMING.md §4–§5):
 *   - The gateway calls our hook with HTTP Basic `mediamtx:<MEDIAMTX_AUTH_SHARED_SECRET>`.
 *   - We call the gateway's Control API with HTTP Basic `cctv-api:<derived password>`; the
 *     gateway forwards those credentials to the same hook (`action: "api"`), which accepts them.
 *     The password is derived from the shared secret (HMAC-SHA256), so no extra setting is
 *     needed and knowing one of the two values does not reveal the other.
 */

export const HOOK_USERNAME = 'mediamtx';
export const CONTROL_USERNAME = 'cctv-api';

export function deriveControlPassword(sharedSecret: string): string {
  return hmacSha256Hex(sharedSecret, 'mediamtx-control-api/v1');
}

export type StreamingRuntime = {
  /** STREAMING_ENABLED. When false no gateway call is ever made. */
  enabled: boolean;
  gateway: StreamingGateway;
  targetPolicy: TargetPolicy;
  /** Public base URL of the gateway's WHEP endpoint (no trailing slash). */
  whepBaseUrl: string;
  sessionTtlSeconds: number;
  iceServers: readonly IceServer[];
  /** Shared secret the gateway presents to the auth hook; null = hook refuses everything. */
  hookSecret: string | null;
  /** Password the hook accepts for the API's own Control API calls; null = none accepted. */
  controlPassword: string | null;
  healthIntervalSeconds: number;
  probe: ProbeOptions;
};

/** Stands in for the gateway while streaming is disabled: every call fails without I/O. */
class DisabledGateway implements StreamingGateway {
  private fail(operation: string): never {
    throw new GatewayError('disabled', operation);
  }
  info = () => Promise.resolve().then(() => this.fail('info'));
  upsertPath = () => Promise.resolve().then(() => this.fail('paths.replace'));
  deletePath = () => Promise.resolve().then(() => this.fail('paths.delete'));
  listPathNames = () => Promise.resolve().then(() => this.fail('paths.list'));
  getPathState = () => Promise.resolve().then(() => this.fail('paths.get'));
  getSourceState = () => Promise.resolve().then(() => this.fail('sources.get'));
  listSessions = () => Promise.resolve().then(() => this.fail('sessions.list'));
  kickSession = () => Promise.resolve().then(() => this.fail('sessions.kick'));
}

function fromConfig(): StreamingRuntime {
  const secret = config.MEDIAMTX_AUTH_SHARED_SECRET ?? null;
  const enabled = config.STREAMING_ENABLED && secret !== null;
  const controlPassword = secret === null ? null : deriveControlPassword(secret);
  return {
    enabled,
    gateway:
      enabled && controlPassword !== null
        ? new MediaMtxGateway({
            baseUrl: config.MEDIAMTX_CONTROL_URL,
            username: CONTROL_USERNAME,
            password: controlPassword,
          })
        : new DisabledGateway(),
    targetPolicy: createTargetPolicy({ allowedCidrs: config.CAMERA_ALLOWED_CIDRS }),
    whepBaseUrl: config.MEDIAMTX_WEBRTC_PUBLIC_URL.replace(/\/+$/, ''),
    sessionTtlSeconds: config.STREAM_SESSION_TTL_SECONDS,
    iceServers: config.WEBRTC_ICE_SERVERS,
    hookSecret: enabled ? secret : null,
    controlPassword: enabled ? controlPassword : null,
    healthIntervalSeconds: config.CAMERA_HEALTH_INTERVAL_SECONDS,
    probe: {},
  };
}

let current: StreamingRuntime = fromConfig();

/** The live streaming runtime. Read it at call time — never capture it at module load. */
export function getStreaming(): StreamingRuntime {
  return current;
}

/** Test seam: replaces parts of the runtime; returns a function that restores the previous one. */
export function overrideStreaming(patch: Partial<StreamingRuntime>): () => void {
  const previous = current;
  current = { ...current, ...patch };
  return () => {
    current = previous;
  };
}

/** Back to the configuration-derived runtime. */
export function resetStreaming(): void {
  current = fromConfig();
}
