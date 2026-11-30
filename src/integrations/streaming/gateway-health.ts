import { getStreaming } from './runtime';

export type StreamingHealth = 'ok' | 'degraded' | 'disabled';

/** Readiness probes must answer quickly even when the gateway host swallows packets. */
const PROBE_TIMEOUT_MS = 1_500;

/**
 * State of the media gateway for `/health/ready`: `ok` when the Control API answers our
 * authenticated `GET /v3/info`, `degraded` when it is unreachable or refuses our credentials.
 * Streaming being down never fails readiness — attendance must stay usable.
 */
export async function checkStreamingGateway(): Promise<StreamingHealth> {
  const streaming = getStreaming();
  if (!streaming.enabled) return 'disabled';
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      streaming.gateway.info(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('probe timed out')), PROBE_TIMEOUT_MS);
      }),
    ]);
    return 'ok';
  } catch {
    return 'degraded';
  } finally {
    clearTimeout(timer);
  }
}
