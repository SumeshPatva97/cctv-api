import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { Router, type Express } from 'express';
import helmet from 'helmet';
import { API_PREFIX } from './common/auth/cookies';
import { csrfProtection, isAllowedOrigin } from './common/middleware/csrf';
import { errorHandler, notFoundHandler } from './common/middleware/error-handler';
import { httpLogger, requestContextMiddleware, requestId } from './common/middleware/request-context';
import { config } from './config';
import { modules as registeredModules, type ModuleDefinition } from './modules';

export type CreateAppOptions = {
  /** Module list to mount. Defaults to the registry; tests add throwaway modules. */
  modules?: readonly ModuleDefinition[];
};

/**
 * Builds the Express application from the module registry. This file knows nothing about
 * individual features — add or change a module in `src/modules/<name>/` only.
 *
 * Order matters:
 *   request id → access log → security headers → body/cookie parsers → request context
 *   → root-mounted modules (health, internal callbacks: no CORS/CSRF/cookie auth)
 *   → /api/v1: CORS allowlist → CSRF (origin + double submit) → module routers
 *   → 404 → error envelope
 */
export function createApp(options: CreateAppOptions = {}): Express {
  const modules = options.modules ?? registeredModules;
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.TRUST_PROXY);
  app.set('etag', false);
  app.set('query parser', 'simple');

  app.use(requestId);
  app.use(httpLogger);
  app.use(
    helmet({
      // JSON API: nothing is rendered, so lock the document policy down completely.
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'same-site' },
      referrerPolicy: { policy: 'no-referrer' },
      hsts: config.COOKIE_SECURE ? { maxAge: 15_552_000, includeSubDomains: true } : false,
    }),
  );
  app.use(express.json({ limit: '100kb' }));
  app.use(cookieParser());
  app.use(requestContextMiddleware);

  // Machine-facing routers: health probes and gateway callbacks.
  for (const module of modules) {
    if (module.mount === 'root') app.use(module.basePath, module.router);
  }

  const api = Router();
  api.use(
    cors({
      origin: (origin, callback) => callback(null, origin === undefined || isAllowedOrigin(origin)),
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'Idempotency-Key'],
      exposedHeaders: [
        'X-Request-Id',
        'Idempotency-Replayed',
        'Retry-After',
        'Content-Disposition',
        'RateLimit',
      ],
      maxAge: 600,
    }),
  );
  api.use(csrfProtection);
  api.use((_req, res, next) => {
    // API responses are per-user; never let a shared cache keep them.
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  for (const module of modules) {
    if ((module.mount ?? 'api') === 'api') api.use(module.basePath, module.router);
  }
  app.use(API_PREFIX, api);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
