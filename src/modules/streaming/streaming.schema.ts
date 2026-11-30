import { idParams, timestampSchema, uuidSchema, z } from '../../common/validation';

/** docs/API-CONTRACT.md §8 — stream sessions and the gateway auth hook. */

export const streamSessionSchema = z
  .object({
    sessionId: uuidSchema,
    cameraId: uuidSchema,
    protocol: z.enum(['WHEP']),
    whepUrl: z.string().url().openapi({
      description: 'POST the SDP offer to exactly this URL (it carries the session id the gateway checks)',
      example:
        'https://stream.example.com/cam_0123456789abcdef0123456789abcdef/whep?sid=6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11',
    }),
    token: z.string().openapi({
      description: 'Opaque bearer token for the WHEP request. Shown once; only its hash is stored.',
    }),
    expiresAt: timestampSchema,
    iceServers: z.array(
      z.object({
        urls: z.array(z.string()),
        username: z.string().optional(),
        credential: z.string().optional(),
      }),
    ),
  })
  .openapi('StreamSession');
export type StreamSessionDto = z.infer<typeof streamSessionSchema>;

export const streamSessionParamsSchema = idParams('sessionId');
export type StreamSessionParams = z.infer<typeof streamSessionParamsSchema>;

/**
 * Body MediaMTX v1.21.4 posts to the auth hook (docs/STREAMING.md §4.2). Parsed leniently —
 * anything that does not fit is simply denied — and never logged (it carries the viewer token).
 */
export const gatewayAuthBodySchema = z
  .object({
    ip: z.string().max(100).optional(),
    user: z.string().max(512).optional(),
    password: z.string().max(4096).optional(),
    token: z.string().max(4096).optional(),
    action: z.string().max(32),
    path: z.string().max(512).optional(),
    protocol: z.string().max(32).optional(),
    id: z.string().max(64).nullable().optional(),
    query: z.string().max(2048).optional(),
    userAgent: z.string().max(2048).optional(),
  })
  .passthrough()
  .openapi('MediaMtxAuthRequest');
export type GatewayAuthBody = z.infer<typeof gatewayAuthBodySchema>;

export const gatewayAuthResponseSchema = z
  .object({
    expireAt: timestampSchema.optional().openapi({
      description: 'Present for an allowed viewer: the gateway closes the session at this instant',
    }),
  })
  .openapi('MediaMtxAuthResponse');
