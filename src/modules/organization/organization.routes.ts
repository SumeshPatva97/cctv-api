import { Router } from 'express';
import { requireAuth, requirePermission } from '../../common/auth/middleware';
import { validate } from '../../common/validation';
import * as controller from './organization.controller';
import { updateOrganizationBodySchema } from './organization.schema';

/** /api/v1/organization — settings of the caller's own organization. */
export const organizationRouter = Router();

organizationRouter.get(
  '/',
  requireAuth,
  requirePermission('settings:read', { organizationWide: true }),
  controller.get,
);
organizationRouter.patch(
  '/',
  requireAuth,
  requirePermission('settings:manage', { organizationWide: true }),
  validate({ body: updateOrganizationBodySchema }),
  controller.update,
);
