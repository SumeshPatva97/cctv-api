import { prisma } from '../../common/db/prisma';
import { logger } from '../../common/logger';
import {
  describeFailure,
  mapWithConcurrency,
  runInBackground,
} from '../../integrations/streaming/background';
import { CAMERA_PATH_PREFIX, PROBE_PATH_PREFIX } from '../../integrations/streaming/connection-probe';
import { isGatewayError } from '../../integrations/streaming/errors';
import { getStreaming } from '../../integrations/streaming/runtime';
import { emitCameraStatusChanged } from './camera-events';
import { checkCameraHealth, recordHealth, resolveGatewaySource } from './camera-health';
import * as repository from './cameras.repository';

/**
 * Keeps the gateway's path list equal to the camera registry.
 *
 * Gateway paths exist in the gateway's memory only (lost on restart and on a config reload —
 * docs/STREAMING.md §6), so the registry is the source of truth and this module pushes it:
 *   - `scheduleProvision` / `scheduleDeprovision` right after a camera change (in the
 *     background: a gateway problem never fails the request that changed the camera);
 *   - `reconcileGateway` periodically: adds what is missing, removes orphans, and re-pushes
 *     everything after a gateway restart and at a slow cadence (DNS re-validation).
 *
 * Status lifecycle: PENDING (registered, no gateway path yet) → CONFIGURING (path pushed, first
 * health result pending) → ONLINE / OFFLINE / ERROR (health-driven) → DISABLED (by an operator).
 */

export type ProvisionResult =
  /** Path pushed to the gateway. */
  | 'provisioned'
  /** Streaming disabled, camera gone or disabled: nothing to do. */
  | 'skipped'
  /** Gateway unreachable: status stays as it is, the reconciler retries. */
  | 'gateway_unavailable'
  /** The camera cannot be pushed (target not allowed, unresolvable, secret unusable): status ERROR. */
  | 'not_provisionable';

/** Probe paths older than this are leftovers of a crashed process and are removed. */
export const STALE_PROBE_PATH_MS = 60_000;
/** Every path is re-pushed at least this often (re-validates DNS → IP for hostname targets). */
export const FULL_REFRESH_INTERVAL_MS = 15 * 60 * 1000;
const RECONCILE_CONCURRENCY = 4;

const inFlight = new Map<string, Promise<ProvisionResult>>();

async function provision(cameraId: string, checkHealth: boolean): Promise<ProvisionResult> {
  const streaming = getStreaming();
  if (!streaming.enabled) return 'skipped';

  const camera = await repository.findForGateway(prisma, cameraId);
  if (!camera || camera.status === 'DISABLED') return 'skipped';

  const source = await resolveGatewaySource(camera);
  if (!source.ok) {
    // Not pushable right now: make sure no stale path keeps pulling the old target.
    await streaming.gateway.deletePath(camera.streamPath).catch(() => undefined);
    await recordHealth(camera, { code: source.code, latencyMs: null, hasAudio: false }, 'GATEWAY', {
      allowFromPending: true,
    });
    return 'not_provisionable';
  }

  try {
    await streaming.gateway.upsertPath({
      name: camera.streamPath,
      sourceUrl: source.sourceUrl,
      transport: source.transport,
      onDemand: true,
    });
  } catch (error) {
    if (isGatewayError(error)) {
      logger.warn({ cameraId, failure: describeFailure(error) }, 'camera path could not be provisioned');
      return 'gateway_unavailable';
    }
    throw error;
  }

  if (camera.status === 'PENDING') {
    const moved = await prisma.camera.updateMany({
      where: { id: camera.id, deletedAt: null, status: 'PENDING' },
      data: { status: 'CONFIGURING' },
    });
    if (moved.count > 0) await emitCameraStatusChanged(camera, 'CONFIGURING');
  }
  if (checkHealth) await checkCameraHealth(camera.id, 'SCHEDULED');
  return 'provisioned';
}

/**
 * Pushes one camera to the gateway (idempotent upsert). Concurrent calls for the same camera
 * share one run. `checkHealth` follows up with a health check so a new camera reaches
 * ONLINE / OFFLINE / ERROR without waiting for the next scheduled pass.
 */
export function provisionCamera(
  cameraId: string,
  options: { checkHealth?: boolean } = {},
): Promise<ProvisionResult> {
  const running = inFlight.get(cameraId);
  if (running) return running;
  const run = provision(cameraId, options.checkHealth ?? true).finally(() => inFlight.delete(cameraId));
  inFlight.set(cameraId, run);
  return run;
}

/** Fire-and-forget provisioning after a camera was created, enabled or reconfigured. */
export function scheduleProvision(cameraId: string): void {
  if (!getStreaming().enabled) return;
  runInBackground('camera.provision', () => provisionCamera(cameraId));
}

/** Fire-and-forget removal of a gateway path (camera disabled or deleted). Drops its viewers. */
export function scheduleDeprovision(streamPath: string): void {
  const streaming = getStreaming();
  if (!streaming.enabled) return;
  // If this fails the reconciler removes the path as an orphan on its next pass.
  runInBackground('camera.deprovision', () => streaming.gateway.deletePath(streamPath));
}

// ───────────────────────── reconciler ─────────────────────────

export type ReconcileResult = {
  /** false: streaming disabled or gateway unreachable — nothing was compared. */
  ran: boolean;
  provisioned: number;
  removed: number;
};

let lastGatewayStart: string | null = null;
let lastFullRefreshAt = 0;

/** Forget what the reconciler knows about the gateway (tests, runtime swap). */
export function resetReconcilerState(): void {
  lastGatewayStart = null;
  lastFullRefreshAt = 0;
}

/**
 * One reconciliation pass. Safe to run on several API instances: every step is an idempotent
 * upsert or delete.
 */
export async function reconcileGateway(now: Date = new Date()): Promise<ReconcileResult> {
  const streaming = getStreaming();
  const nothing: ReconcileResult = { ran: false, provisioned: 0, removed: 0 };
  if (!streaming.enabled) return nothing;

  let existing: Set<string>;
  let gatewayStart: string;
  try {
    gatewayStart = (await streaming.gateway.info()).startedAt;
    existing = new Set(await streaming.gateway.listPathNames());
  } catch (error) {
    if (isGatewayError(error)) return nothing;
    throw error;
  }

  const restarted = lastGatewayStart !== null && lastGatewayStart !== gatewayStart;
  const fullRefresh =
    lastGatewayStart === null || restarted || now.getTime() - lastFullRefreshAt >= FULL_REFRESH_INTERVAL_MS;
  if (restarted) logger.info('media gateway restarted; re-provisioning every camera path');
  lastGatewayStart = gatewayStart;
  if (fullRefresh) lastFullRefreshAt = now.getTime();

  const desired = await prisma.camera.findMany({
    where: { deletedAt: null, status: { not: 'DISABLED' } },
    select: { id: true, streamPath: true, status: true },
  });
  const desiredPaths = new Set(desired.map((camera) => camera.streamPath));

  let provisioned = 0;
  const toPush = desired.filter(
    (camera) => fullRefresh || camera.status === 'PENDING' || !existing.has(camera.streamPath),
  );
  await mapWithConcurrency(toPush, RECONCILE_CONCURRENCY, async (camera) => {
    try {
      // A camera that never had a path gets its first health check right away.
      const result = await provisionCamera(camera.id, { checkHealth: camera.status === 'PENDING' });
      if (result === 'provisioned') provisioned += 1;
    } catch (error) {
      logger.warn({ cameraId: camera.id, failure: describeFailure(error) }, 'camera reconciliation failed');
    }
  });

  let removed = 0;
  for (const name of existing) {
    try {
      if (name.startsWith(CAMERA_PATH_PREFIX) && !desiredPaths.has(name)) {
        if (await streaming.gateway.deletePath(name)) removed += 1;
      } else if (name.startsWith(PROBE_PATH_PREFIX)) {
        // Probe paths are deleted by the probe itself; one that lingers belongs to a dead process.
        const source = await streaming.gateway.getSourceState(name);
        const createdAt = source?.createdAt ? Date.parse(source.createdAt) : Number.NaN;
        if (Number.isFinite(createdAt) && now.getTime() - createdAt > STALE_PROBE_PATH_MS) {
          if (await streaming.gateway.deletePath(name)) removed += 1;
        }
      }
    } catch (error) {
      if (!isGatewayError(error)) throw error;
      logger.warn({ failure: describeFailure(error) }, 'gateway path cleanup failed');
    }
  }
  return { ran: true, provisioned, removed };
}
