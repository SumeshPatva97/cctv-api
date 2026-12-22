import type { CameraHealthSource, CameraHealthStatus, CameraStatus } from '@prisma/client';
import { prisma } from '../../common/db/prisma';
import { logger } from '../../common/logger';
import { describeFailure, mapWithConcurrency } from '../../integrations/streaming/background';
import {
  classifyTracks,
  probeSource,
  type ConnectionCode,
  type ProbeOutcome,
} from '../../integrations/streaming/connection-probe';
import { isGatewayError } from '../../integrations/streaming/errors';
import { buildRtspUrl } from '../../integrations/streaming/rtsp-url';
import { getStreaming } from '../../integrations/streaming/runtime';
import type { GatewayTransport } from '../../integrations/streaming/types';
import { emitCameraHealthChanged, emitCameraStatusChanged } from './camera-events';
import { openCameraSecret } from './camera-secret';
import * as repository from './cameras.repository';
import type { CameraForGateway } from './cameras.repository';

/**
 * Camera health: one evaluation shared by the scheduled job and `test-connection`.
 *
 * How a camera is checked (decided from the measurements in docs/STREAMING.md §7):
 *   - If its live path is streaming right now (somebody is watching) → ONLINE, no extra pull.
 *   - Otherwise a brief pull through a temporary probe path: connect, read the track list,
 *     disconnect. Typically well under a second per camera per interval; nothing streams
 *     continuously and on-demand paths stay idle.
 * A manual test always does the real pull.
 *
 * What is stored: `camera_health_events` gets a row only when the result changed, at most once
 * per HEALTH_EVENT_HEARTBEAT_MS otherwise, and for every manual test. Rows older than
 * HEALTH_EVENT_RETENTION_MS are deleted by the health job.
 */

export const HEALTH_EVENT_HEARTBEAT_MS = 60 * 60 * 1000;
export const HEALTH_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const HEALTH_CHECK_CONCURRENCY = 4;
/** How many times a health result is applied before giving up when the camera status keeps moving under it. */
const RECORD_ATTEMPTS = 3;

/** Fixed, non-sensitive texts. Never built from gateway output. */
export const CONNECTION_MESSAGES: Record<ConnectionCode, string> = {
  OK: 'The camera stream is reachable and playable',
  UNREACHABLE: 'The camera could not be reached from the media gateway',
  TIMEOUT: 'The camera did not answer in time',
  AUTH_FAILED: 'The camera rejected the stored credentials',
  STREAM_NOT_FOUND: 'The camera has no stream at the configured path',
  UNSUPPORTED_CODEC: 'The camera stream uses a video codec browsers cannot play (use H.264 or VP8)',
  TARGET_NOT_ALLOWED: 'The camera address is outside the allowed camera networks',
  GATEWAY_UNAVAILABLE: 'The media gateway is currently unavailable',
  UNKNOWN: 'The camera stream could not be opened',
};
export const AUDIO_WARNING = ' Warning: the camera also sends an audio track; disable audio on the device.';

export function healthStatusFor(code: ConnectionCode): CameraHealthStatus {
  if (code === 'OK') return 'ONLINE';
  if (code === 'UNREACHABLE' || code === 'TIMEOUT') return 'OFFLINE';
  return 'ERROR';
}

/** Statuses of a camera that has a gateway path and is driven by health results. */
export const HEALTH_DRIVEN_STATUSES: readonly CameraStatus[] = ['CONFIGURING', 'ONLINE', 'OFFLINE', 'ERROR'];

export type HealthCheck = {
  code: ConnectionCode;
  status: CameraHealthStatus;
  message: string;
  latencyMs: number | null;
  checkedAt: Date;
};

export type GatewaySource =
  { ok: true; sourceUrl: string; transport: GatewayTransport } | { ok: false; code: ConnectionCode };

/**
 * Turns a camera row + its secret into the gateway source. Re-runs the SSRF policy every time
 * (DNS may have changed) and uses the resolved IP — never the hostname — in the URL.
 * The returned `sourceUrl` contains the password: pass it to the gateway only.
 */
export async function resolveGatewaySource(camera: CameraForGateway): Promise<GatewaySource> {
  const decision = await getStreaming().targetPolicy.check(camera.host);
  if (!decision.allowed) {
    return { ok: false, code: decision.reason === 'unresolvable' ? 'UNREACHABLE' : 'TARGET_NOT_ALLOWED' };
  }
  try {
    const secret = openCameraSecret(camera.id, camera.secret);
    return {
      ok: true,
      sourceUrl: buildRtspUrl({
        address: decision.address,
        port: camera.port,
        path: secret.path,
        username: secret.username,
        password: secret.password,
      }),
      transport: camera.transport === 'UDP' ? 'udp' : 'tcp',
    };
  } catch {
    // Missing/unreadable secret or an unbuildable URL: nothing about it may be surfaced.
    return { ok: false, code: 'UNKNOWN' };
  }
}

async function evaluate(camera: CameraForGateway, source: CameraHealthSource): Promise<ProbeOutcome> {
  const streaming = getStreaming();
  if (!streaming.enabled) return { code: 'GATEWAY_UNAVAILABLE', latencyMs: null, hasAudio: false };

  const gatewaySource = await resolveGatewaySource(camera);
  if (!gatewaySource.ok) return { code: gatewaySource.code, latencyMs: null, hasAudio: false };

  if (source === 'SCHEDULED') {
    try {
      const live = await streaming.gateway.getPathState(camera.streamPath);
      if (live?.available) return { ...classifyTracks(live.tracks), latencyMs: null };
    } catch (error) {
      if (isGatewayError(error)) return { code: 'GATEWAY_UNAVAILABLE', latencyMs: null, hasAudio: false };
      throw error;
    }
  }
  return probeSource(streaming.gateway, gatewaySource, streaming.probe);
}

/**
 * Stores a health result and moves the camera status. `allowFromPending` lets provisioning
 * move a camera straight from PENDING to ERROR when it cannot be provisioned at all.
 */
export async function recordHealth(
  camera: CameraForGateway,
  outcome: ProbeOutcome,
  source: CameraHealthSource,
  options: { allowFromPending?: boolean } = {},
): Promise<HealthCheck> {
  const checkedAt = new Date();
  const status = healthStatusFor(outcome.code);
  const message = CONNECTION_MESSAGES[outcome.code] + (outcome.hasAudio ? AUDIO_WARNING : '');
  const result: HealthCheck = {
    code: outcome.code,
    status,
    message,
    latencyMs: outcome.latencyMs,
    checkedAt,
  };

  // A gateway problem says nothing about the camera: keep its status and history untouched.
  if (outcome.code === 'GATEWAY_UNAVAILABLE') return result;

  // The status is read, then written with a guard on what was read (a concurrent disable/delete
  // must win). When the guard misses because the status moved in between — the first check
  // after provisioning and a manual test at the same moment, for example — the result is
  // applied again on the new status instead of being dropped: a manual test always leaves its
  // row in the history.
  for (let attempt = 0; attempt < RECORD_ATTEMPTS; attempt += 1) {
    const current = await prisma.camera.findFirst({
      where: { id: camera.id, deletedAt: null },
      select: { status: true, lastHealthStatus: true },
    });
    if (!current) return result;

    const previous = await repository.latestHealthEvent(prisma, camera.id);
    const previousCode = (previous?.details as { code?: unknown } | null | undefined)?.code;
    const changed = !previous || previous.status !== status || previousCode !== outcome.code;
    const heartbeatDue =
      previous !== null && checkedAt.getTime() - previous.checkedAt.getTime() >= HEALTH_EVENT_HEARTBEAT_MS;

    const healthDriven =
      HEALTH_DRIVEN_STATUSES.includes(current.status) ||
      (options.allowFromPending === true && current.status === 'PENDING');
    const nextStatus: CameraStatus = healthDriven ? status : current.status;
    // A background result for a camera that is not (or no longer) driven by health checks —
    // disabled while its probe was in flight, for example — is stale: drop it. Only a manual
    // test is recorded for such a camera, and it never changes the status.
    if (!healthDriven && source !== 'MANUAL_TEST') return result;

    const applied = await prisma.$transaction(async (tx) => {
      const updated = await tx.camera.updateMany({
        where: { id: camera.id, deletedAt: null, status: current.status },
        data: {
          status: nextStatus,
          lastHealthStatus: status,
          lastHealthCheckAt: checkedAt,
          ...(status === 'ONLINE' ? { lastOnlineAt: checkedAt } : {}),
        },
      });
      if (updated.count === 0) return false;
      if (source === 'MANUAL_TEST' || changed || heartbeatDue) {
        await repository.createHealthEvent(tx, {
          organizationId: camera.organizationId,
          cameraId: camera.id,
          status,
          source,
          checkedAt,
          details: {
            code: outcome.code,
            message,
            ...(outcome.latencyMs !== null ? { latencyMs: outcome.latencyMs } : {}),
          },
        });
      }
      return true;
    });
    if (!applied) continue;

    if (nextStatus !== current.status) await emitCameraStatusChanged(camera, nextStatus);
    if (current.lastHealthStatus !== status) await emitCameraHealthChanged(camera, status, checkedAt);
    return result;
  }
  return result;
}

/** Checks one camera and stores the result. Null when the camera no longer exists. */
export async function checkCameraHealth(
  cameraId: string,
  source: Extract<CameraHealthSource, 'SCHEDULED' | 'MANUAL_TEST'>,
): Promise<HealthCheck | null> {
  const camera = await repository.findForGateway(prisma, cameraId);
  if (!camera) return null;
  return recordHealth(camera, await evaluate(camera, source), source);
}

/**
 * One pass of the scheduled health check over every provisioned camera, with bounded
 * concurrency. Skipped entirely while the gateway is unreachable.
 */
export async function runHealthPass(): Promise<{ checked: number; skipped: boolean }> {
  const streaming = getStreaming();
  if (!streaming.enabled) return { checked: 0, skipped: true };
  try {
    await streaming.gateway.info();
  } catch (error) {
    if (isGatewayError(error)) return { checked: 0, skipped: true };
    throw error;
  }

  const cameras = await prisma.camera.findMany({
    where: { deletedAt: null, status: { in: [...HEALTH_DRIVEN_STATUSES] } },
    select: { id: true },
    orderBy: { lastHealthCheckAt: { sort: 'asc', nulls: 'first' } },
  });
  let checked = 0;
  await mapWithConcurrency(cameras, HEALTH_CHECK_CONCURRENCY, async ({ id }) => {
    try {
      await checkCameraHealth(id, 'SCHEDULED');
      checked += 1;
    } catch (error) {
      // One camera must not abort the pass. Log the failure class only, never the error object.
      logger.warn({ cameraId: id, failure: describeFailure(error) }, 'camera health check failed');
    }
  });
  return { checked, skipped: false };
}

export async function purgeOldHealthEvents(now: Date = new Date()): Promise<number> {
  const result = await prisma.cameraHealthEvent.deleteMany({
    where: { checkedAt: { lt: new Date(now.getTime() - HEALTH_EVENT_RETENTION_MS) } },
  });
  return result.count;
}
