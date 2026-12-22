import { z } from '../../common/validation';
import { errorResponseSchema, registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { reportsRouter } from './reports.routes';
import {
  attendanceReportMetaSchema,
  attendanceReportQuerySchema,
  attendanceReportRowSchema,
  cameraHealthReportQuerySchema,
  cameraHealthRowSchema,
  exportBodySchema,
  workingHoursRowSchema,
} from './reports.schema';

const tags = ['Reports'];
const rangeNote = '`from` and `to` are required (inclusive, at most 92 days).';

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/reports/attendance',
    operationId: 'getAttendanceReport',
    tags,
    summary: 'Attendance report: one row per employee and work date (attended or absent)',
    description:
      `${rangeNote} \`meta.summary\` covers every row matching the filters and reconciles with ` +
      '`GET /attendance`. `present` includes late days. Absent = scheduled, no check-in, shift start + grace passed.',
    auth: 'session',
    permission: 'reports:view',
    request: { query: attendanceReportQuerySchema },
    response: { status: 200, list: attendanceReportRowSchema, meta: attendanceReportMetaSchema },
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/reports/working-hours',
    operationId: 'getWorkingHoursReport',
    tags,
    summary: 'Working-hours report: one row per employee',
    description: rangeNote,
    auth: 'session',
    permission: 'reports:view',
    request: { query: attendanceReportQuerySchema },
    response: { status: 200, list: workingHoursRowSchema },
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/reports/camera-health',
    operationId: 'getCameraHealthReport',
    tags,
    summary: 'Camera health report: one row per camera in the caller’s camera scope',
    description: `${rangeNote} Requires \`reports:view\` AND \`cameras:read\`.`,
    auth: 'session',
    permission: 'reports:view',
    request: { query: cameraHealthReportQuerySchema },
    response: { status: 200, list: cameraHealthRowSchema },
  });

  // CSV download: not a JSON envelope, so it is registered directly.
  registry.registerPath({
    method: 'post',
    path: '/api/v1/reports/exports',
    operationId: 'exportReport',
    tags,
    summary: 'Export a report as CSV',
    description:
      'UTF-8 with BOM, RFC 4180 quoting, formula-injection-safe cells; times are in the organization timezone ' +
      '(named in the column header). More than 50 000 rows → `422`. Rate-limited and audited.\n\n' +
      '**Permission:** `reports:export`',
    security: [{ accessCookie: [] }],
    request: {
      headers: z.object({
        'X-CSRF-Token': z.string().openapi({ description: 'Must equal the `cctv_csrf` cookie' }),
      }),
      body: { required: true, content: { 'application/json': { schema: exportBodySchema } } },
    },
    responses: {
      200: {
        description: 'CSV attachment',
        content: { 'text/csv': { schema: z.string().openapi({ format: 'binary' }) } },
      },
      ...Object.fromEntries(
        (
          [
            [400, 'Validation failed — `VALIDATION_ERROR`'],
            [401, 'Not authenticated — `SESSION_REVOKED`, `UNAUTHENTICATED`'],
            [403, 'Forbidden — `CSRF_FAILED`, `FORBIDDEN`'],
            [422, 'Unprocessable — `UNPROCESSABLE`'],
            [429, 'Rate limited — `RATE_LIMITED`'],
            [500, 'Unexpected error — `INTERNAL_ERROR`'],
          ] as const
        ).map(([status, description]) => [
          status,
          { description, content: { 'application/json': { schema: errorResponseSchema } } },
        ]),
      ),
    },
  });
}

export const reportsModule: ModuleDefinition = {
  name: 'reports',
  basePath: '/reports',
  router: reportsRouter,
  registerOpenApi,
};
