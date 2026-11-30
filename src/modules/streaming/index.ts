import { userAccessEvents } from '../../common/auth/access-events';
import { startStreamingJobs, stopStreamingJobs } from '../../jobs/camera-jobs';
import { registerApiPath, type OpenAPIRegistry } from '../../openapi/registry';
import type { ModuleDefinition } from '../module.types';
import { handleUserAccessChange } from './stream-sessions.service';
import { mediamtxInternalRouter, streamingRouter } from './streaming.routes';
import {
  gatewayAuthBodySchema,
  gatewayAuthResponseSchema,
  streamSessionParamsSchema,
} from './streaming.schema';

// A disabled user, changed roles, an admin-forced sign-out or a password reset must also end
// that user's live-view sessions. Subscribed at import so it holds wherever the app is built.
userAccessEvents.on(handleUserAccessChange);

function registerOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'delete',
    path: '/stream-sessions/{sessionId}',
    tags: ['Streaming'],
    summary: 'End a live-view session',
    description:
      'Allowed for the session’s owner, or for a caller with `cameras:manage` on its camera (anyone else gets `404`). ' +
      'Revokes the token, kicks the viewer at the media gateway and emits `stream.session_revoked`. ' +
      'Idempotent: an already expired or revoked session also answers `204`.',
    auth: 'session',
    request: { params: streamSessionParamsSchema },
    response: { status: 204 },
  });
}

function registerInternalOpenApi(registry: OpenAPIRegistry): void {
  registerApiPath(registry, {
    method: 'post',
    path: '/internal/mediamtx/auth',
    absolutePath: true,
    tags: ['Internal'],
    summary: 'Media gateway authorization hook',
    description:
      'Called by MediaMTX for every action (not by browsers; must not be routed by the public reverse proxy). ' +
      'Authenticated with HTTP Basic `mediamtx:<MEDIAMTX_AUTH_SHARED_SECRET>`. Answers `200 {"expireAt"}` for a ' +
      '`read` over `webrtc` with a valid, unexpired, unrevoked stream token on exactly that camera path, `200 {}` ' +
      'for the API’s own Control API calls, and **`401` with an empty body** for everything else.',
    auth: 'public',
    request: { body: gatewayAuthBodySchema },
    response: { status: 200, raw: gatewayAuthResponseSchema },
  });
}

export const streamingModule: ModuleDefinition = {
  name: 'streaming',
  basePath: '/stream-sessions',
  router: streamingRouter,
  registerOpenApi,
  startJobs: ({ logger }) => startStreamingJobs(logger),
  stopJobs: () => stopStreamingJobs(),
};

/** Internal, non-/api/v1 router for the media gateway (shared-secret protected). */
export const streamingInternalModule: ModuleDefinition = {
  name: 'streaming-internal',
  mount: 'root',
  basePath: '/internal/mediamtx',
  router: mediamtxInternalRouter,
  registerOpenApi: registerInternalOpenApi,
};
