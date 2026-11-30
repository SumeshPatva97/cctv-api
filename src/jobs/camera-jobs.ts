import type { Logger } from '../common/logger';
import { settleBackground } from '../integrations/streaming/background';
import { getStreaming } from '../integrations/streaming/runtime';
import { purgeOldHealthEvents, runHealthPass } from '../modules/cameras/camera-health';
import { reconcileGateway } from '../modules/cameras/camera-provisioning';
import { sweepStreamSessions } from '../modules/streaming/stream-sessions.service';
import { createIntervalJob, type IntervalJob } from './interval-job';

/**
 * Background work of the camera and streaming modules. Started through the modules'
 * `startJobs` (module registry), never awaited at startup: an unreachable gateway must not
 * delay or prevent the API from serving attendance.
 *
 *   reconciler   every 30 s      registry → gateway paths (and right at start)
 *   health       CAMERA_HEALTH_INTERVAL_SECONDS   brief pull per provisioned camera
 *   retention    hourly          old camera_health_events
 *   sweep        every 30 s      expired/old stream sessions, unaccounted gateway viewers
 *
 * With STREAMING_ENABLED=false only the database-side housekeeping runs; no job touches the
 * gateway. All jobs tolerate several API instances (idempotent upserts/deletes/updates).
 */

export const RECONCILE_INTERVAL_MS = 30_000;
export const SWEEP_INTERVAL_MS = 30_000;
const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

let cameraJobs: IntervalJob[] = [];
let streamingJobs: IntervalJob[] = [];

export function startCameraJobs(logger: Logger): void {
  if (cameraJobs.length > 0) return;
  const streaming = getStreaming();
  cameraJobs = [
    createIntervalJob({
      name: 'camera-health-retention',
      intervalMs: RETENTION_INTERVAL_MS,
      logger,
      runOnStart: true,
      run: () => purgeOldHealthEvents(),
    }),
  ];
  if (streaming.enabled) {
    cameraJobs.push(
      createIntervalJob({
        name: 'camera-reconciler',
        intervalMs: RECONCILE_INTERVAL_MS,
        logger,
        runOnStart: true,
        run: () => reconcileGateway(),
      }),
      createIntervalJob({
        name: 'camera-health',
        intervalMs: streaming.healthIntervalSeconds * 1000,
        logger,
        run: () => runHealthPass(),
      }),
    );
  } else {
    logger.info('streaming is disabled: camera reconciler and health checks are not started');
  }
  for (const job of cameraJobs) job.start();
}

export async function stopCameraJobs(): Promise<void> {
  const jobs = cameraJobs;
  cameraJobs = [];
  await Promise.all(jobs.map((job) => job.stop()));
  await settleBackground();
}

export function startStreamingJobs(logger: Logger): void {
  if (streamingJobs.length > 0) return;
  streamingJobs = [
    createIntervalJob({
      name: 'stream-session-sweep',
      intervalMs: SWEEP_INTERVAL_MS,
      logger,
      runOnStart: true,
      run: () => sweepStreamSessions(),
    }),
  ];
  for (const job of streamingJobs) job.start();
}

export async function stopStreamingJobs(): Promise<void> {
  const jobs = streamingJobs;
  streamingJobs = [];
  await Promise.all(jobs.map((job) => job.stop()));
  await settleBackground();
}
