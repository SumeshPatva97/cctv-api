import { startCameraJobs, stopCameraJobs } from '../../jobs/camera-jobs';
import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import { z } from '../../common/validation';
import type { ModuleDefinition } from '../module.types';
import { streamSessionSchema } from '../streaming/streaming.schema';
import { camerasRouter } from './cameras.routes';
import {
  cameraAssignmentSchema,
  cameraHealthSchema,
  cameraParamsSchema,
  cameraSchema,
  connectionTestResultSchema,
  createCameraBodySchema,
  listCamerasQuerySchema,
  replaceAssignmentsBodySchema,
  updateCameraBodySchema,
} from './cameras.schema';

const tags = ['Cameras'];
const scopeNote =
  'Camera scope applies: a camera outside the caller’s scope for this permission answers `404`.';

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'get',
    path: '/cameras',
    tags,
    summary: 'List cameras',
    description:
      'Cameras visible to the caller (organization-wide grant, site grant or explicit assignment). ' +
      '`connection` is present only on cameras the caller can manage and never contains credentials or the RTSP path.',
    auth: 'session',
    permission: 'cameras:read',
    request: { query: listCamerasQuerySchema },
    response: { status: 200, list: cameraSchema },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/cameras',
    tags,
    summary: 'Register a camera',
    description:
      'Created with status `PENDING`; the gateway path is provisioned asynchronously. The host must resolve only to ' +
      'addresses inside `CAMERA_ALLOWED_CIDRS`, otherwise `422` with `details[0].code = "TARGET_NOT_ALLOWED"`. ' +
      'The RTSP path and credentials are write-only.',
    auth: 'session',
    permission: 'cameras:manage',
    request: { body: createCameraBodySchema },
    response: { status: 201, data: cameraSchema },
    errors: ['UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/cameras/{cameraId}',
    tags,
    summary: 'Get a camera',
    description: scopeNote,
    auth: 'session',
    permission: 'cameras:read',
    request: { params: cameraParamsSchema },
    response: { status: 200, data: cameraSchema },
  });
  registerApiPath(registry, {
    method: 'patch',
    path: '/cameras/{cameraId}',
    tags,
    summary: 'Update, disable or enable a camera',
    description:
      `${scopeNote} \`status: "DISABLED"\` revokes every stream session and removes the gateway path; ` +
      '`status: "PENDING"` re-enables (or re-provisions) it. An omitted `password` keeps the stored one — ' +
      'except when `host` changes on a camera with a stored login: then `username` and `password` are required ' +
      '(a value, or `null` for none), otherwise `422` with both fields in `details`; the stored login is never ' +
      'sent to another address. Changing the connection sets the camera back to `PENDING` until it is ' +
      're-provisioned, and a request that carries any connection field (`host`, `port`, `transport`, `rtspPath`, ' +
      '`username`, `password`) counts against the connection-test rate limit (10/min per user, shared with ' +
      '`test-connection`).',
    auth: 'session',
    permission: 'cameras:manage',
    request: { params: cameraParamsSchema, body: updateCameraBodySchema },
    response: { status: 200, data: cameraSchema },
    errors: ['UNPROCESSABLE', 'RATE_LIMITED'],
  });
  registerApiPath(registry, {
    method: 'delete',
    path: '/cameras/{cameraId}',
    tags,
    summary: 'Delete a camera',
    description: `${scopeNote} Soft delete: revokes stream sessions, removes the gateway path and erases the stored credentials.`,
    auth: 'session',
    permission: 'cameras:manage',
    request: { params: cameraParamsSchema },
    response: { status: 204 },
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/cameras/{cameraId}/test-connection',
    tags,
    summary: 'Test the connection to a camera',
    description:
      `${scopeNote} Pulls the stream briefly through the media gateway and reports a code. Can take up to ~15 s ` +
      '(clients should allow 20 s). Rate-limited (10/min per user). The result never echoes credentials, hosts or URLs. ' +
      'Supported video codecs: H.264 and VP8; anything else is `UNSUPPORTED_CODEC`.',
    auth: 'session',
    permission: 'cameras:manage',
    request: { params: cameraParamsSchema },
    response: { status: 200, data: connectionTestResultSchema },
    errors: ['RATE_LIMITED'],
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/cameras/{cameraId}/health',
    tags,
    summary: 'Camera health and recent health events',
    description: scopeNote,
    auth: 'session',
    permission: 'cameras:read',
    request: { params: cameraParamsSchema },
    response: { status: 200, data: cameraHealthSchema },
  });
  registerApiPath(registry, {
    method: 'get',
    path: '/cameras/{cameraId}/assignments',
    tags,
    summary: 'List the users explicitly assigned to a camera',
    description: scopeNote,
    auth: 'session',
    permission: 'cameras:manage',
    request: { params: cameraParamsSchema },
    response: { status: 200, data: z.array(cameraAssignmentSchema) },
  });
  registerApiPath(registry, {
    method: 'put',
    path: '/cameras/{cameraId}/assignments',
    tags,
    summary: 'Replace the users explicitly assigned to a camera',
    description: `${scopeNote} Stream sessions of removed users on this camera are revoked.`,
    auth: 'session',
    permission: 'cameras:manage',
    request: { params: cameraParamsSchema, body: replaceAssignmentsBodySchema },
    response: { status: 200, data: z.array(cameraAssignmentSchema) },
    errors: ['UNPROCESSABLE'],
  });
  registerApiPath(registry, {
    method: 'post',
    path: '/cameras/{cameraId}/stream-session',
    tags: ['Streaming'],
    summary: 'Start a live-view session',
    description:
      `${scopeNote} Returns a short-lived token for the WHEP endpoint of the media gateway ` +
      '(`POST {whepUrl}`, `Authorization: Bearer {token}`, SDP offer with one recvonly video transceiver). ' +
      'The gateway closes the viewer at `expiresAt`; request a new session ~30 s earlier to keep watching. ' +
      'Rate-limited (30/min per user) and audited (`camera.stream_started`). Disabled camera → `409`; ' +
      'streaming disabled or gateway unreachable → `503`.',
    auth: 'session',
    permission: 'cameras:view_live',
    request: { params: cameraParamsSchema },
    response: { status: 201, data: streamSessionSchema },
    errors: ['CONFLICT', 'RATE_LIMITED', 'STREAMING_UNAVAILABLE'],
  });
}

export const camerasModule: ModuleDefinition = {
  name: 'cameras',
  basePath: '/cameras',
  router: camerasRouter,
  registerOpenApi,
  startJobs: ({ logger }) => startCameraJobs(logger),
  stopJobs: () => stopCameraJobs(),
};
