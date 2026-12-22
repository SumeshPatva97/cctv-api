import { Router, type RequestHandler } from 'express';
import { requireAuth, requirePermission } from '../../common/auth/middleware';
import { cameraTestRateLimiter, streamSessionRateLimiter } from '../../common/middleware/rate-limit';
import { validate } from '../../common/validation';
import * as controller from './cameras.controller';
import {
  cameraParamsSchema,
  createCameraBodySchema,
  listCamerasQuerySchema,
  replaceAssignmentsBodySchema,
  updateCameraBodySchema,
} from './cameras.schema';

/**
 * /api/v1/cameras — contract §8. `requirePermission` is the coarse gate; the service applies
 * the camera scope of the same permission (out of scope → 404).
 */
export const camerasRouter = Router();

const params = validate({ params: cameraParamsSchema });

const CONNECTION_FIELDS = ['host', 'port', 'transport', 'rtspPath', 'username', 'password'] as const;

/**
 * Changing where or how a camera is pulled makes the gateway probe the new target, and the
 * outcome is readable from `/health` — the same thing `test-connection` does. Such a PATCH
 * therefore spends the same budget (10 per minute per user), or editing the port would be an
 * unthrottled way to scan the camera networks.
 */
const reconfigureRateLimiter: RequestHandler = (req, res, next) => {
  const body: unknown = req.body;
  const touchesConnection =
    typeof body === 'object' &&
    body !== null &&
    CONNECTION_FIELDS.some((field) => (body as Record<string, unknown>)[field] !== undefined);
  if (!touchesConnection) {
    next();
    return;
  }
  void cameraTestRateLimiter()(req, res, next);
};

camerasRouter.get(
  '/',
  requireAuth,
  requirePermission('cameras:read'),
  validate({ query: listCamerasQuerySchema }),
  controller.list,
);
camerasRouter.post(
  '/',
  requireAuth,
  requirePermission('cameras:manage'),
  validate({ body: createCameraBodySchema }),
  controller.create,
);
camerasRouter.get('/:cameraId', requireAuth, requirePermission('cameras:read'), params, controller.get);
camerasRouter.patch(
  '/:cameraId',
  requireAuth,
  requirePermission('cameras:manage'),
  reconfigureRateLimiter,
  validate({ params: cameraParamsSchema, body: updateCameraBodySchema }),
  controller.update,
);
camerasRouter.delete(
  '/:cameraId',
  requireAuth,
  requirePermission('cameras:manage'),
  params,
  controller.remove,
);

camerasRouter.post(
  '/:cameraId/test-connection',
  requireAuth,
  requirePermission('cameras:manage'),
  cameraTestRateLimiter(),
  params,
  controller.testConnection,
);
camerasRouter.get(
  '/:cameraId/health',
  requireAuth,
  requirePermission('cameras:read'),
  params,
  controller.health,
);
camerasRouter.get(
  '/:cameraId/assignments',
  requireAuth,
  requirePermission('cameras:manage'),
  params,
  controller.listAssignments,
);
camerasRouter.put(
  '/:cameraId/assignments',
  requireAuth,
  requirePermission('cameras:manage'),
  validate({ params: cameraParamsSchema, body: replaceAssignmentsBodySchema }),
  controller.replaceAssignments,
);
camerasRouter.post(
  '/:cameraId/stream-session',
  requireAuth,
  requirePermission('cameras:view_live'),
  streamSessionRateLimiter(),
  params,
  controller.startStreamSession,
);
