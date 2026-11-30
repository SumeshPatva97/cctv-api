import { randomBytes } from 'node:crypto';
import { isGatewayError } from './errors';
import type { GatewayTrack, GatewayTransport, StreamingGateway } from './types';

/**
 * Brief pull of a camera through the gateway, used by `test-connection` and the health job.
 *
 * An idle on-demand path says nothing about its camera, so the probe adds a temporary
 * `test_<32 hex>` path with `sourceOnDemand: false` (the gateway connects at once), polls until
 * the stream is available or the source reports an error, and ALWAYS deletes the path again.
 * Measured against MediaMTX v1.21.4 (docs/STREAMING.md §7): available after 50–300 ms, wrong
 * credentials after 0.3–3.5 s, a silent host only after the gateway's 10 s dial timeout.
 *
 * Probe paths are never given a stream token, so no viewer can read them.
 */

export const CONNECTION_CODES = [
  'OK',
  'UNREACHABLE',
  'TIMEOUT',
  'AUTH_FAILED',
  'STREAM_NOT_FOUND',
  'UNSUPPORTED_CODEC',
  'TARGET_NOT_ALLOWED',
  'GATEWAY_UNAVAILABLE',
  'UNKNOWN',
] as const;
export type ConnectionCode = (typeof CONNECTION_CODES)[number];

export type ProbeOutcome = {
  code: ConnectionCode;
  /** Time until the stream was available; null when it never was. */
  latencyMs: number | null;
  /** The camera also sends audio (must be disabled at the device — the gateway cannot strip it). */
  hasAudio: boolean;
};

export const PROBE_PATH_PREFIX = 'test_';
export const CAMERA_PATH_PREFIX = 'cam_';

/** Video codecs the first release promises to play in the browser (contract §8). */
const SUPPORTED_VIDEO = new Set(['H264', 'VP8']);
const AUDIO_CODECS = new Set(['OPUS', 'MPEG4AUDIO', 'MPEG1AUDIO', 'G711', 'G722', 'LPCM', 'AC3', 'VORBIS']);

/**
 * Maps the gateway's `lastError` text to a contract code. Substring tests only: the dial errors
 * are operating-system strings (Windows and Linux word them differently). The text itself
 * contains the camera's host:port and must never be returned or logged.
 */
export function classifySourceError(lastError: string): ConnectionCode {
  const text = lastError.toLowerCase();
  if (/status code: 40[13]\b/.test(text)) return 'AUTH_FAILED';
  if (/status code: 40[04]\b/.test(text)) return 'STREAM_NOT_FOUND';
  if (/i\/o timeout|timed out|deadline exceeded/.test(text)) return 'TIMEOUT';
  if (/refused|no such host|unreachable|no route to host/.test(text)) return 'UNREACHABLE';
  return 'UNKNOWN';
}

export function classifyTracks(tracks: readonly GatewayTrack[]): Pick<ProbeOutcome, 'code' | 'hasAudio'> {
  const codecs = tracks.map((track) => track.codec.toUpperCase());
  return {
    code: codecs.some((codec) => SUPPORTED_VIDEO.has(codec)) ? 'OK' : 'UNSUPPORTED_CODEC',
    hasAudio: codecs.some((codec) => AUDIO_CODECS.has(codec)),
  };
}

export type ProbeOptions = {
  /** Total time to wait for a verdict (default 12 s — above the gateway's 10 s dial timeout). */
  deadlineMs?: number;
  pollIntervalMs?: number;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function newProbePathName(): string {
  return `${PROBE_PATH_PREFIX}${randomBytes(16).toString('hex')}`;
}

export async function probeSource(
  gateway: StreamingGateway,
  source: { sourceUrl: string; transport: GatewayTransport },
  options: ProbeOptions = {},
): Promise<ProbeOutcome> {
  const deadlineMs = options.deadlineMs ?? 12_000;
  const pollIntervalMs = options.pollIntervalMs ?? 250;
  const name = newProbePathName();
  const startedAt = Date.now();

  try {
    await gateway.upsertPath({
      name,
      sourceUrl: source.sourceUrl,
      transport: source.transport,
      onDemand: false,
    });

    while (Date.now() - startedAt < deadlineMs) {
      const [path, sourceState] = await Promise.all([
        gateway.getPathState(name),
        gateway.getSourceState(name),
      ]);
      if (!path) return { code: 'UNKNOWN', latencyMs: null, hasAudio: false };
      if (path.available) {
        return { ...classifyTracks(path.tracks), latencyMs: Date.now() - startedAt };
      }
      if (sourceState?.state === 'error' && sourceState.lastError !== '') {
        return { code: classifySourceError(sourceState.lastError), latencyMs: null, hasAudio: false };
      }
      await sleep(pollIntervalMs);
    }
    return { code: 'TIMEOUT', latencyMs: null, hasAudio: false };
  } catch (error) {
    if (isGatewayError(error)) return { code: 'GATEWAY_UNAVAILABLE', latencyMs: null, hasAudio: false };
    throw error;
  } finally {
    // Always: even a failed upsert may have created the path (timeout after the gateway acted).
    await gateway.deletePath(name).catch(() => undefined);
  }
}
