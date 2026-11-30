import { Router } from 'express';
import { requireAuth, requirePermission } from '../../common/auth/middleware';
import { validate } from '../../common/validation';
import * as controller from './users.controller';
import {
  createUserBodySchema,
  listUsersQuerySchema,
  resetPasswordBodySchema,
  updateUserBodySchema,
  userParamsSchema,
} from './users.schema';

/** /api/v1/users — organization-wide grants only (non-workforce admin resource). */
export const usersRouter = Router();

const canRead = requirePermission('users:read', { organizationWide: true });
const canManage = requirePermission('users:manage', { organizationWide: true });

usersRouter.get('/', requireAuth, canRead, validate({ query: listUsersQuerySchema }), controller.list);
usersRouter.post('/', requireAuth, canManage, validate({ body: createUserBodySchema }), controller.create);
usersRouter.get('/:userId', requireAuth, canRead, validate({ params: userParamsSchema }), controller.get);
usersRouter.patch(
  '/:userId',
  requireAuth,
  canManage,
  validate({ params: userParamsSchema, body: updateUserBodySchema }),
  controller.update,
);
usersRouter.post(
  '/:userId/reset-password',
  requireAuth,
  canManage,
  validate({ params: userParamsSchema, body: resetPasswordBodySchema }),
  controller.resetPassword,
);
usersRouter.post(
  '/:userId/reset-mfa',
  requireAuth,
  canManage,
  validate({ params: userParamsSchema }),
  controller.resetMfa,
);
usersRouter.post(
  '/:userId/revoke-sessions',
  requireAuth,
  canManage,
  validate({ params: userParamsSchema }),
  controller.revokeSessions,
);
