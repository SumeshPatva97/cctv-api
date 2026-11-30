import type { CameraHealthStatus, CameraStatus } from '@prisma/client';
import { prisma } from '../../common/db/prisma';
import { logger } from '../../common/logger';
import { realtime, rooms } from '../../realtime';
import * as repository from './cameras.repository';

/**
 * Realtime invalidation hints for cameras (contract §9). Payloads carry ids and states only —
 * never hosts, URLs or credentials. Delivered to everyone whose `cameras:read` scope includes
 * the camera: the organization-wide room, the site room, and — because explicit assignments
 * get no room — each assigned user individually.
 */

type CameraRef = { id: string; organizationId: string; siteId: string };

async function emit(camera: CameraRef, event: string, payload: Record<string, unknown>): Promise<void> {
  realtime.emitToRoom(
    [rooms.camerasAll(camera.organizationId), rooms.camerasSite(camera.organizationId, camera.siteId)],
    event,
    payload,
  );
  try {
    for (const userId of await repository.assignedUserIds(prisma, camera.id)) {
      realtime.emitToUser(userId, event, payload);
    }
  } catch (error) {
    // A missed hint is harmless (clients refetch); never let it break the caller.
    logger.warn({ err: error, cameraId: camera.id }, 'could not notify assigned camera users');
  }
}

export function emitCameraStatusChanged(camera: CameraRef, status: CameraStatus): Promise<void> {
  return emit(camera, 'camera.status_changed', { cameraId: camera.id, status });
}

export function emitCameraHealthChanged(
  camera: CameraRef,
  lastHealthStatus: CameraHealthStatus,
  checkedAt: Date,
): Promise<void> {
  return emit(camera, 'camera.health_changed', {
    cameraId: camera.id,
    lastHealthStatus,
    checkedAt: checkedAt.toISOString(),
  });
}
