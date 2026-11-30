import { Router } from 'express';
import { requireAuth, requirePermission } from '../../common/auth/middleware';
import { validate } from '../../common/validation';
import * as controller from './sites.controller';
import {
  createSiteBodySchema,
  listSitesQuerySchema,
  siteParamsSchema,
  updateSiteBodySchema,
} from './sites.schema';
import { SITE_READ_PERMISSIONS } from './sites.service';

/** /api/v1/sites */
export const sitesRouter = Router();

sitesRouter.get(
  '/',
  requireAuth,
  requirePermission(SITE_READ_PERMISSIONS),
  validate({ query: listSitesQuerySchema }),
  controller.list,
);
sitesRouter.post(
  '/',
  requireAuth,
  requirePermission('sites:manage', { organizationWide: true }),
  validate({ body: createSiteBodySchema }),
  controller.create,
);
sitesRouter.get(
  '/:siteId',
  requireAuth,
  requirePermission(SITE_READ_PERMISSIONS),
  validate({ params: siteParamsSchema }),
  controller.get,
);
sitesRouter.patch(
  '/:siteId',
  requireAuth,
  requirePermission('sites:manage', { organizationWide: true }),
  validate({ params: siteParamsSchema, body: updateSiteBodySchema }),
  controller.update,
);
