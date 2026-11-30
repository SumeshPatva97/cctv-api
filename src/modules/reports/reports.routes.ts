import { Router } from 'express';
import { getPrincipal, requireAuth, requirePermission } from '../../common/auth/middleware';
import { exportRateLimiter } from '../../common/middleware/rate-limit';
import { validate, validatedBody, validatedQuery } from '../../common/validation';
import {
  attendanceReportQuerySchema,
  cameraHealthReportQuerySchema,
  exportBodySchema,
  type AttendanceReportQuery,
  type CameraHealthReportQuery,
  type ExportBody,
} from './reports.schema';
import * as service from './reports.service';

/** /api/v1/reports — scoped with the same resolvers as `GET /attendance`, so totals reconcile. */
export const reportsRouter = Router();

const canView = requirePermission('reports:view');

reportsRouter.get(
  '/attendance',
  requireAuth,
  canView,
  validate({ query: attendanceReportQuerySchema }),
  async (req, res) => {
    res.json(await service.attendanceReport(getPrincipal(req), validatedQuery<AttendanceReportQuery>(req)));
  },
);

reportsRouter.get(
  '/working-hours',
  requireAuth,
  canView,
  validate({ query: attendanceReportQuerySchema }),
  async (req, res) => {
    res.json(await service.workingHoursReport(getPrincipal(req), validatedQuery<AttendanceReportQuery>(req)));
  },
);

reportsRouter.get(
  '/camera-health',
  requireAuth,
  canView,
  requirePermission('cameras:read'),
  validate({ query: cameraHealthReportQuerySchema }),
  async (req, res) => {
    res.json(
      await service.cameraHealthReport(getPrincipal(req), validatedQuery<CameraHealthReportQuery>(req)),
    );
  },
);

reportsRouter.post(
  '/exports',
  requireAuth,
  requirePermission('reports:export'),
  exportRateLimiter(),
  validate({ body: exportBodySchema }),
  async (req, res) => {
    const exported = await service.exportReport(getPrincipal(req), validatedBody<ExportBody>(req));
    res
      .status(200)
      .setHeader('Content-Type', 'text/csv; charset=utf-8')
      .setHeader('Content-Disposition', `attachment; filename="${exported.filename}"`)
      .send(exported.csv);
  },
);
