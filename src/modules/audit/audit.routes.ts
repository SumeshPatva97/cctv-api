import { Router } from 'express';
import { getPrincipal, requireAuth, requirePermission } from '../../common/auth/middleware';
import { validate, validatedQuery } from '../../common/validation';
import { listAuditLogsQuerySchema, type ListAuditLogsQuery } from './audit.schema';
import * as service from './audit.service';

/** /api/v1/audit-logs — read-only viewer of the append-only audit trail. */
export const auditRouter = Router();

auditRouter.get(
  '/',
  requireAuth,
  requirePermission('audit:read', { organizationWide: true }),
  validate({ query: listAuditLogsQuerySchema }),
  async (req, res) => {
    res.json(await service.listAuditLogs(getPrincipal(req), validatedQuery<ListAuditLogsQuery>(req)));
  },
);
