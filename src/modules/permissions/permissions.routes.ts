import { Router } from 'express';
import { requireAuth, requirePermission } from '../../common/auth/middleware';
import { PERMISSION_CATALOG } from '../../common/auth/permissions';
import { single, z } from '../../common/validation';

export const permissionSchema = z.object({ key: z.string(), description: z.string() }).openapi('Permission');

/** /api/v1/permissions — the static permission catalog (unpaginated). */
export const permissionsRouter = Router();

permissionsRouter.get(
  '/',
  requireAuth,
  requirePermission('roles:read', { organizationWide: true }),
  (_req, res) => {
    res.json(single(PERMISSION_CATALOG.map(({ key, description }) => ({ key, description }))));
  },
);
