import { Router, type RequestHandler } from 'express';
import { getPrincipal, requireAuth } from '../../common/auth/middleware';
import { validate, validatedParams } from '../../common/validation';
import { authorizeGatewayRequest, revokeStreamSessionById } from './stream-sessions.service';
import { streamSessionParamsSchema, type StreamSessionParams } from './streaming.schema';

/**
 * /api/v1/stream-sessions — contract §8. Issuing a session is `POST /cameras/:id/stream-session`
 * (cameras router); this router only ends one. No permission gate: the owner may always end
 * their own session; anyone else needs `cameras:manage` for that camera (checked in the service).
 */
export const streamingRouter = Router();

const remove: RequestHandler = async (req, res) => {
  await revokeStreamSessionById(getPrincipal(req), validatedParams<StreamSessionParams>(req).sessionId);
  res.status(204).end();
};

streamingRouter.delete('/:sessionId', requireAuth, validate({ params: streamSessionParamsSchema }), remove);

/**
 * /internal/mediamtx — MediaMTX → API, mounted on the bare app (no CORS, cookies or CSRF).
 * Must not be reachable through the public reverse proxy. The gateway authenticates with HTTP
 * Basic `mediamtx:<MEDIAMTX_AUTH_SHARED_SECRET>` (compared in constant time).
 *
 * The gateway only looks at the status: 2xx allows, anything else denies. A denial is `401`
 * with an EMPTY body — MediaMTX writes the body of a non-2xx answer into its own log.
 */
export const mediamtxInternalRouter = Router();

const authHook: RequestHandler = async (req, res) => {
  const decision = await authorizeGatewayRequest(req.get('authorization'), req.body);
  res.setHeader('Cache-Control', 'no-store');
  if (!decision.allow) {
    res.status(401).end();
    return;
  }
  res.status(200).json(decision.body);
};

mediamtxInternalRouter.post('/auth', authHook);
