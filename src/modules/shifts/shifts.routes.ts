import { Router } from 'express';
import { getPrincipal, requireAuth, requirePermission } from '../../common/auth/middleware';
import type { PermissionKey } from '../../common/auth/permissions';
import { single, validate, validatedBody, validatedParams, validatedQuery } from '../../common/validation';
import {
  createShiftBodySchema,
  listShiftsQuerySchema,
  shiftParamsSchema,
  updateShiftBodySchema,
  type CreateShiftBody,
  type ListShiftsQuery,
  type ShiftParams,
  type UpdateShiftBody,
} from './shifts.schema';
import * as service from './shifts.service';

/** /api/v1/shifts */
export const shiftsRouter = Router();

/** Shifts are reference data for the employee screens, hence also `employees:read` (pickers). */
export const SHIFT_READ_PERMISSIONS: readonly PermissionKey[] = ['shifts:read', 'employees:read'];
const canRead = requirePermission(SHIFT_READ_PERMISSIONS);
const canManage = requirePermission('shifts:manage', { organizationWide: true });

shiftsRouter.get('/', requireAuth, canRead, validate({ query: listShiftsQuerySchema }), async (req, res) => {
  res.json(await service.listShifts(getPrincipal(req), validatedQuery<ListShiftsQuery>(req)));
});

shiftsRouter.post(
  '/',
  requireAuth,
  canManage,
  validate({ body: createShiftBodySchema }),
  async (req, res) => {
    const shift = await service.createShift(getPrincipal(req), validatedBody<CreateShiftBody>(req));
    res.status(201).json(single(shift));
  },
);

shiftsRouter.get(
  '/:shiftId',
  requireAuth,
  canRead,
  validate({ params: shiftParamsSchema }),
  async (req, res) => {
    res.json(single(await service.getShift(getPrincipal(req), validatedParams<ShiftParams>(req).shiftId)));
  },
);

shiftsRouter.patch(
  '/:shiftId',
  requireAuth,
  canManage,
  validate({ params: shiftParamsSchema, body: updateShiftBodySchema }),
  async (req, res) => {
    const shift = await service.updateShift(
      getPrincipal(req),
      validatedParams<ShiftParams>(req).shiftId,
      validatedBody<UpdateShiftBody>(req),
    );
    res.json(single(shift));
  },
);

shiftsRouter.delete(
  '/:shiftId',
  requireAuth,
  canManage,
  validate({ params: shiftParamsSchema }),
  async (req, res) => {
    await service.archiveShift(getPrincipal(req), validatedParams<ShiftParams>(req).shiftId);
    res.status(204).end();
  },
);
