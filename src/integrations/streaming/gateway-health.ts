import { config } from '../../config';

export type StreamingHealth = 'ok' | 'degraded' | 'disabled';

const PROBE_TIMEOUT_MS = 1_500;

/**
 * Reachability probe of the MediaMTX control API for `/health/ready`.
 * Any HTTP answer (even 401) proves the gateway is up; a network error or timeout means
 * "degraded". Streaming being down never fails readiness — attendance must stay usable.
 *
 * Owned by the streaming integration: replace the probe with a real client call when the
 * MediaMTX adapter lands (keep the signature).
 */
export async function checkStreamingGateway(): Promise<StreamingHealth> {
  if (!config.STREAMING_ENABLED) return 'disabled';
  try {
    const url = new URL('/v3/paths/list', config.MEDIAMTX_CONTROL_URL);
    await fetch(url, { method: 'GET', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return 'ok';
  } catch {
    return 'degraded';
  }
}
