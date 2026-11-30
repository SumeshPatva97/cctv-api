import { Router, type Request, type Response } from 'express';
import { getPrincipal, requireAuth, requirePermission } from '../../common/auth/middleware';
import { IDEMPOTENCY_HEADER, idempotent } from '../../common/middleware/idempotency';
import { clock } from '../../common/utils/clock';
import { single, validate, validatedBody, validatedParams, validatedQuery } from '../../common/validation';
import * as engine from './attendance.engine';
import { notifyAttendanceUpdated, notifyCorrectionUpdated } from './attendance.realtime';
import {
  adjustmentBodySchema,
  approveCorrectionBodySchema,
  attendanceParamsSchema,
  breakEndBodySchema,
  breakStartBodySchema,
  checkInBodySchema,
  checkOutBodySchema,
  correctionParamsSchema,
  createCorrectionBodySchema,
  listAttendanceQuerySchema,
  listCorrectionsQuerySchema,
  myAttendanceQuerySchema,
  mySummaryQuerySchema,
  rejectCorrectionBodySchema,
  type AdjustmentBody,
  type ApproveCorrectionBody,
  type AttendanceParams,
  type BreakEndBody,
  type BreakStartBody,
  type CheckInBody,
  type CheckOutBody,
  type CorrectionParams,
  type CreateCorrectionBody,
  type ListAttendanceQuery,
  type ListCorrectionsQuery,
  type MyAttendanceQuery,
  type MySummaryQuery,
  type RejectCorrectionBody,
} from './attendance.schema';
import * as service from './attendance.service';
import * as corrections from './corrections.service';

/**
 * /api/v1/attendance. Manual attendance is the system of record and has NO dependency on
 * cameras or streaming: nothing here imports from those modules or reads their configuration.
 */
export const attendanceRouter = Router();

const self = requirePermission('attendance:self');

/** Common input of the four employee actions; the server clock is the authoritative time. */
function actionInput(req: Request, body: { clientTime?: string; note?: string }) {
  const principal = getPrincipal(req);
  return {
    organizationId: principal.organizationId,
    employeeId: service.requireOwnEmployeeId(principal),
    actorUserId: principal.userId,
    at: clock.now(),
    clientTime: body.clientTime ? new Date(body.clientTime) : null,
    note: body.note ?? null,
    idempotencyKey: req.get(IDEMPOTENCY_HEADER) ?? null,
  };
}

async function respondWithToday(
  req: Request,
  res: Response,
  status: 200 | 201,
  result: engine.ActionResult,
): Promise<void> {
  const principal = getPrincipal(req);
  const today = await service.getToday(
    principal.organizationId,
    result.employeeId,
    clock.now(),
    result.attendanceDayId,
  );
  notifyAttendanceUpdated([result.attendanceDayId]);
  res.status(status).json(single(today));
}

// ───────────────────────── own attendance ─────────────────────────

attendanceRouter.get('/me/today', requireAuth, self, async (req, res) => {
  const principal = getPrincipal(req);
  const employeeId = service.requireOwnEmployeeId(principal);
  res.json(single(await service.getToday(principal.organizationId, employeeId, clock.now())));
});

attendanceRouter.get(
  '/me/summary',
  requireAuth,
  self,
  validate({ query: mySummaryQuerySchema }),
  async (req, res) => {
    res.json(single(await service.getOwnSummary(getPrincipal(req), validatedQuery<MySummaryQuery>(req))));
  },
);

attendanceRouter.get(
  '/me',
  requireAuth,
  self,
  validate({ query: myAttendanceQuerySchema }),
  async (req, res) => {
    res.json(await service.listOwnDays(getPrincipal(req), validatedQuery<MyAttendanceQuery>(req)));
  },
);

attendanceRouter.post(
  '/check-in',
  requireAuth,
  self,
  validate({ body: checkInBodySchema }),
  idempotent('attendance.check-in'),
  async (req, res) => {
    const body = validatedBody<CheckInBody>(req);
    const result = await engine.checkIn({ ...actionInput(req, body), siteId: body.siteId ?? null });
    await respondWithToday(req, res, 201, result);
  },
);

attendanceRouter.post(
  '/check-out',
  requireAuth,
  self,
  validate({ body: checkOutBodySchema }),
  idempotent('attendance.check-out'),
  async (req, res) => {
    const result = await engine.checkOut(actionInput(req, validatedBody<CheckOutBody>(req)));
    await respondWithToday(req, res, 200, result);
  },
);

attendanceRouter.post(
  '/breaks/start',
  requireAuth,
  self,
  validate({ body: breakStartBodySchema }),
  idempotent('attendance.break-start'),
  async (req, res) => {
    const body = validatedBody<BreakStartBody>(req);
    const result = await engine.startBreak({ ...actionInput(req, body), breakType: body.breakType });
    await respondWithToday(req, res, 201, result);
  },
);

attendanceRouter.post(
  '/breaks/end',
  requireAuth,
  self,
  validate({ body: breakEndBodySchema }),
  idempotent('attendance.break-end'),
  async (req, res) => {
    const result = await engine.endBreak(actionInput(req, validatedBody<BreakEndBody>(req)));
    await respondWithToday(req, res, 200, result);
  },
);

// ───────────────────────── corrections (before "/:attendanceId") ─────────────────────────

attendanceRouter.get(
  '/corrections',
  requireAuth,
  requirePermission(['attendance:self', 'corrections:review']),
  validate({ query: listCorrectionsQuerySchema }),
  async (req, res) => {
    res.json(await corrections.listCorrections(getPrincipal(req), validatedQuery<ListCorrectionsQuery>(req)));
  },
);

attendanceRouter.post(
  '/corrections',
  requireAuth,
  self,
  validate({ body: createCorrectionBodySchema }),
  async (req, res) => {
    const correction = await corrections.createCorrection(
      getPrincipal(req),
      validatedBody<CreateCorrectionBody>(req),
    );
    notifyCorrectionUpdated(correction.id);
    res.status(201).json(single(correction));
  },
);

attendanceRouter.get(
  '/corrections/:id',
  requireAuth,
  requirePermission(['attendance:self', 'corrections:review']),
  validate({ params: correctionParamsSchema }),
  async (req, res) => {
    const { id } = validatedParams<CorrectionParams>(req);
    res.json(single(await corrections.getCorrection(getPrincipal(req), id)));
  },
);

attendanceRouter.post(
  '/corrections/:id/approve',
  requireAuth,
  requirePermission('corrections:review'),
  validate({ params: correctionParamsSchema, body: approveCorrectionBodySchema }),
  async (req, res) => {
    const { correction, result } = await corrections.approveCorrection(
      getPrincipal(req),
      validatedParams<CorrectionParams>(req).id,
      validatedBody<ApproveCorrectionBody>(req).note,
    );
    notifyCorrectionUpdated(correction.id);
    notifyAttendanceUpdated(result.affectedDayIds);
    res.json(single(correction));
  },
);

attendanceRouter.post(
  '/corrections/:id/reject',
  requireAuth,
  requirePermission('corrections:review'),
  validate({ params: correctionParamsSchema, body: rejectCorrectionBodySchema }),
  async (req, res) => {
    const correction = await corrections.rejectCorrection(
      getPrincipal(req),
      validatedParams<CorrectionParams>(req).id,
      validatedBody<RejectCorrectionBody>(req).note,
    );
    notifyCorrectionUpdated(correction.id);
    res.json(single(correction));
  },
);

attendanceRouter.post(
  '/corrections/:id/cancel',
  requireAuth,
  requirePermission(['attendance:self', 'corrections:review']),
  validate({ params: correctionParamsSchema }),
  async (req, res) => {
    const correction = await corrections.cancelCorrection(
      getPrincipal(req),
      validatedParams<CorrectionParams>(req).id,
    );
    notifyCorrectionUpdated(correction.id);
    res.json(single(correction));
  },
);

// ───────────────────────── scoped views and adjustments ─────────────────────────

attendanceRouter.post(
  '/adjustments',
  requireAuth,
  requirePermission('attendance:manage'),
  validate({ body: adjustmentBodySchema }),
  async (req, res) => {
    const { detail, result } = await service.createAdjustment(
      getPrincipal(req),
      validatedBody<AdjustmentBody>(req),
    );
    notifyAttendanceUpdated(result.affectedDayIds);
    res.status(201).json(single(detail));
  },
);

attendanceRouter.get(
  '/',
  requireAuth,
  requirePermission('attendance:read'),
  validate({ query: listAttendanceQuerySchema }),
  async (req, res) => {
    res.json(await service.listDays(getPrincipal(req), validatedQuery<ListAttendanceQuery>(req)));
  },
);

attendanceRouter.get(
  '/:attendanceId',
  requireAuth,
  requirePermission(['attendance:read', 'attendance:self']),
  validate({ params: attendanceParamsSchema }),
  async (req, res) => {
    const { attendanceId } = validatedParams<AttendanceParams>(req);
    res.json(single(await service.getDayDetail(getPrincipal(req), attendanceId)));
  },
);
