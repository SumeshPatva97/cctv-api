import { randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';
import pinoHttp from 'pino-http';
import { requestContext } from '../context/request-context';
import { logger } from '../logger';

export function generateRequestId(): string {
  return `req_${randomBytes(12).toString('hex')}`;
}

/**
 * Assigns `req.requestId` (`req_…`) and echoes it as `X-Request-Id` on every response. The id is
 * always generated server-side; a client-supplied header is never trusted.
 */
export const requestId: RequestHandler = (req, res, next) => {
  req.requestId = generateRequestId();
  res.setHeader('X-Request-Id', req.requestId);
  next();
};

/** Structured access log (one line per request) carrying the request id. */
export const httpLogger = pinoHttp({
  logger,
  genReqId: (req) => (req as { requestId?: string }).requestId ?? generateRequestId(),
  customLogLevel: (_req, res, error) => {
    if (error || res.statusCode >= 500) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  },
  customProps: (req) => {
    const principal = (req as { principal?: { userId: string; organizationId: string } }).principal;
    return principal ? { userId: principal.userId, organizationId: principal.organizationId } : {};
  },
  serializers: {
    // Never log bodies, cookies or query strings (they may carry tokens).
    req: (req: { id: string; method: string; url?: string }) => ({
      id: req.id,
      method: req.method,
      path: (req.url ?? '').split('?')[0],
    }),
    res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
  },
  autoLogging: { ignore: (req) => (req.url ?? '').startsWith('/health/') },
});

/**
 * Opens the AsyncLocalStorage request context. Mounted AFTER the body parsers (stream
 * callbacks would otherwise lose the context) and before any route.
 */
export const requestContextMiddleware: RequestHandler = (req, _res, next) => {
  requestContext.run(
    {
      requestId: req.requestId,
      ipAddress: req.ip ?? null,
      userAgent: req.get('user-agent')?.slice(0, 512) ?? null,
      principal: null,
    },
    next,
  );
};
