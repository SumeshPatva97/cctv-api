import { Router } from 'express';
import { getPrincipal, requireAuth, requirePermission } from '../../common/auth/middleware';
import { single, validate, validatedQuery } from '../../common/validation';
import { dashboardQuerySchema, type DashboardQuery } from './dashboard.schema';
import * as service from './dashboard.service';

/** /api/v1/dashboard */
export const dashboardRouter = Router();

dashboardRouter.get(
  '/summary',
  requireAuth,
  requirePermission('dashboard:view'),
  validate({ query: dashboardQuerySchema }),
  async (req, res) => {
    const { date } = validatedQuery<DashboardQuery>(req);
    res.json(single(await service.getSummary(getPrincipal(req), date)));
  },
);
