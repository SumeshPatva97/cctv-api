import { isIP } from 'node:net';
import {
  emailSchema,
  idParams,
  paginationQuerySchema,
  searchQuerySchema,
  sortSchema,
  timestampSchema,
  uuidSchema,
  z,
} from '../../common/validation';
import { CONNECTION_CODES } from '../../integrations/streaming/connection-probe';

/** docs/API-CONTRACT.md §8. */

export const cameraTypeSchema = z.enum(['IP_CAMERA', 'NVR_CHANNEL']);
export const cameraStatusSchema = z.enum([
  'PENDING',
  'CONFIGURING',
  'ONLINE',
  'OFFLINE',
  'ERROR',
  'DISABLED',
]);
export const cameraHealthStatusSchema = z.enum(['ONLINE', 'OFFLINE', 'ERROR']);
export const cameraTransportSchema = z.enum(['TCP', 'UDP']);

// ───────────────────────── responses ─────────────────────────

export const cameraSchema = z
  .object({
    id: uuidSchema,
    name: z.string(),
    description: z.string().nullable(),
    location: z.string().nullable(),
    siteId: uuidSchema,
    site: z.object({ id: uuidSchema, name: z.string() }),
    type: cameraTypeSchema,
    provider: z.enum(['GENERIC_RTSP']),
    status: cameraStatusSchema,
    lastHealthStatus: cameraHealthStatusSchema.nullable(),
    lastHealthCheckAt: timestampSchema.nullable(),
    lastOnlineAt: timestampSchema.nullable(),
    canViewLive: z.boolean(),
    canManage: z.boolean(),
    connection: z
      .object({
        host: z.string(),
        port: z.number().int(),
        transport: cameraTransportSchema,
        hasCredentials: z.boolean(),
      })
      .optional()
      .openapi({
        description:
          'Only for callers who can manage this camera. Never contains the username, password, RTSP path or URL.',
      }),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .openapi('Camera');
export type CameraDto = z.infer<typeof cameraSchema>;

export const cameraHealthEventSchema = z.object({
  id: uuidSchema,
  status: cameraHealthStatusSchema,
  source: z.enum(['SCHEDULED', 'MANUAL_TEST', 'GATEWAY']),
  checkedAt: timestampSchema,
  details: z
    .object({ code: z.string(), message: z.string(), latencyMs: z.number().int().optional() })
    .nullable(),
});

export const cameraHealthSchema = z
  .object({
    cameraId: uuidSchema,
    status: cameraStatusSchema,
    lastHealthStatus: cameraHealthStatusSchema.nullable(),
    lastHealthCheckAt: timestampSchema.nullable(),
    lastOnlineAt: timestampSchema.nullable(),
    recent: z.array(cameraHealthEventSchema).openapi({ description: 'Last 20 health events, newest first' }),
  })
  .openapi('CameraHealth');
export type CameraHealthDto = z.infer<typeof cameraHealthSchema>;

export const connectionTestResultSchema = z
  .object({
    ok: z.boolean(),
    status: cameraHealthStatusSchema,
    code: z.enum(CONNECTION_CODES),
    message: z
      .string()
      .openapi({ description: 'Fixed text per code; never echoes credentials, hosts or URLs' }),
    latencyMs: z.number().int().nullable(),
    checkedAt: timestampSchema,
  })
  .openapi('ConnectionTestResult');
export type ConnectionTestResultDto = z.infer<typeof connectionTestResultSchema>;

export const cameraAssignmentSchema = z
  .object({ userId: uuidSchema, fullName: z.string(), email: emailSchema })
  .openapi('CameraAssignment');
export type CameraAssignmentDto = { userId: string; fullName: string; email: string };

// ───────────────────────── requests ─────────────────────────

export const cameraParamsSchema = idParams('cameraId');
export type CameraParams = z.infer<typeof cameraParamsSchema>;

export const listCamerasQuerySchema = paginationQuerySchema.extend({
  sort: sortSchema(['name', 'status', 'createdAt'], 'name:asc'),
  q: searchQuerySchema,
  status: cameraStatusSchema.optional(),
  siteId: uuidSchema.optional(),
});
export type ListCamerasQuery = z.infer<typeof listCamerasQuerySchema>;

const HOSTNAME =
  /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/;

/**
 * Hostname or IP literal — no scheme, credentials, port, path or whitespace. Syntax only: whether
 * the target is ALLOWED is decided by the SSRF policy (422 TARGET_NOT_ALLOWED).
 */
const hostSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (value) => {
      const unbracketed = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
      return isIP(unbracketed) !== 0 || HOSTNAME.test(value);
    },
    { message: 'Must be a hostname or an IP address (no scheme, credentials, port or path)' },
  )
  .openapi({ example: '192.168.10.21' });

const portSchema = z.number().int().min(1).max(65_535).openapi({ example: 554 });

// eslint-disable-next-line no-control-regex
const RTSP_PATH = /^\/[^\s\u0000-\u001f\u007f]*$/;
// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u001f\u007f]*$/;

const rtspPathSchema = z
  .string()
  .max(512)
  .regex(RTSP_PATH, 'Must start with "/" and contain no whitespace or control characters')
  .openapi({ example: '/Streaming/Channels/101' });

const usernameSchema = z.string().max(128).regex(NO_CONTROL, 'Must not contain control characters');
const passwordSchema = z
  .string()
  .max(128)
  .regex(NO_CONTROL, 'Must not contain control characters')
  .openapi({ format: 'password' });

const nameSchema = z.string().trim().min(1).max(200);
const descriptionSchema = z.string().trim().max(2000);
const locationSchema = z.string().trim().max(500);

export const createCameraBodySchema = z
  .object({
    name: nameSchema,
    siteId: uuidSchema,
    description: descriptionSchema.nullable().optional(),
    location: locationSchema.nullable().optional(),
    type: cameraTypeSchema.optional(),
    host: hostSchema,
    port: portSchema.optional(),
    transport: cameraTransportSchema.optional(),
    rtspPath: rtspPathSchema,
    username: usernameSchema.nullable().optional(),
    password: passwordSchema.nullable().optional(),
  })
  .strict()
  .openapi('CreateCameraRequest');
export type CreateCameraBody = z.infer<typeof createCameraBodySchema>;

export const updateCameraBodySchema = z
  .object({
    name: nameSchema.optional(),
    siteId: uuidSchema.optional(),
    description: descriptionSchema.nullable().optional(),
    location: locationSchema.nullable().optional(),
    type: cameraTypeSchema.optional(),
    host: hostSchema.optional(),
    port: portSchema.optional(),
    transport: cameraTransportSchema.optional(),
    rtspPath: rtspPathSchema.optional(),
    username: usernameSchema
      .nullable()
      .optional()
      .openapi({ description: 'null removes the stored username' }),
    password: passwordSchema
      .nullable()
      .optional()
      .openapi({ description: 'Omit to keep the stored password; null removes it' }),
    status: z
      .enum(['DISABLED', 'PENDING'])
      .optional()
      .openapi({ description: '`DISABLED` disables the camera; `PENDING` re-enables it (re-provisioned)' }),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, { message: 'At least one field is required' })
  .openapi('UpdateCameraRequest');
export type UpdateCameraBody = z.infer<typeof updateCameraBodySchema>;

export const replaceAssignmentsBodySchema = z
  .object({
    userIds: z
      .array(uuidSchema)
      .max(500)
      .refine((ids) => new Set(ids).size === ids.length, { message: 'Must not contain duplicates' }),
  })
  .strict()
  .openapi('ReplaceCameraAssignmentsRequest');
export type ReplaceAssignmentsBody = z.infer<typeof replaceAssignmentsBodySchema>;
