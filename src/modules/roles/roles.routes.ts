import { Router } from 'express';
import { requireAuth, requirePermission } from '../../common/auth/middleware';
import { validate } from '../../common/validation';
import * as controller from './roles.controller';
import {
  createRoleBodySchema,
  listRolesQuerySchema,
  roleParamsSchema,
  updateRoleBodySchema,
} from './roles.schema';

/** /api/v1/roles — organization-wide grants only. */
export const rolesRouter = Router();

const canRead = requirePermission('roles:read', { organizationWide: true });
const canManage = requirePermission('roles:manage', { organizationWide: true });

// The list doubles as the role picker of the user form, hence also `users:read`.
rolesRouter.get(
  '/',
  requireAuth,
  requirePermission(['roles:read', 'users:read'], { organizationWide: true }),
  validate({ query: listRolesQuerySchema }),
  controller.list,
);
rolesRouter.post('/', requireAuth, canManage, validate({ body: createRoleBodySchema }), controller.create);
rolesRouter.get('/:roleId', requireAuth, canRead, validate({ params: roleParamsSchema }), controller.get);
rolesRouter.patch(
  '/:roleId',
  requireAuth,
  canManage,
  validate({ params: roleParamsSchema, body: updateRoleBodySchema }),
  controller.update,
);
rolesRouter.delete(
  '/:roleId',
  requireAuth,
  canManage,
  validate({ params: roleParamsSchema }),
  controller.remove,
);
