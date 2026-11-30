import { createPlaceholderRouter } from '../placeholder';

/**
 * PLACEHOLDER — contract §8: `DELETE /stream-sessions/:sessionId` (mounted at /api/v1/stream-sessions).
 * Replace this with the real router and add `registerOpenApi` / `startJobs` / `stopJobs` in
 * ./index.ts. No file outside this directory needs to change.
 */
export const streamingRouter = createPlaceholderRouter('streaming');

/**
 * PLACEHOLDER — MediaMTX → API callbacks, mounted at `/internal/mediamtx` on the bare app
 * (NOT under /api/v1): no CORS, no cookies, no CSRF. The real router MUST authenticate every
 * request with `config.MEDIAMTX_AUTH_SHARED_SECRET` — the gateway presents it as HTTP Basic
 * (`mediamtx:<secret>`, see docker/mediamtx/mediamtx.yml); compare in constant time with
 * `safeEqual` from src/common/crypto — and must never be exposed through the public reverse proxy.
 */
export const mediamtxInternalRouter = createPlaceholderRouter('streaming (internal MediaMTX callbacks)');
