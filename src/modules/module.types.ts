import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import type { Router } from 'express';
import type { Logger } from '../common/logger';

export type JobContext = { logger: Logger };

/**
 * A feature module as seen by the application shell. `app.ts` mounts the router,
 * `server.ts` starts/stops the jobs and the OpenAPI generator calls `registerOpenApi` —
 * nothing outside the module's own directory has to change when the module grows.
 */
export type ModuleDefinition = {
  /** Unique, kebab-case. */
  name: string;
  /**
   * `api` (default): mounted at `/api/v1` + basePath, behind CORS, cookies and CSRF protection.
   * `root`: mounted at basePath on the bare app — no CSRF, no cookie auth. For health checks
   * and machine-to-machine callbacks (e.g. `/internal/mediamtx`), which must authenticate
   * themselves (shared secret).
   */
  mount?: 'api' | 'root';
  /** e.g. `/cameras` (→ `/api/v1/cameras`) or `/internal/mediamtx` for `mount: 'root'`. */
  basePath: string;
  router: Router;
  /** Describe the module's endpoints for openapi/openapi.yaml (see src/openapi/registry.ts). */
  registerOpenApi?: (registry: OpenAPIRegistry) => void;
  /** Start background work (timers, schedulers). Called once after the HTTP server listens. */
  startJobs?: (context: JobContext) => void | Promise<void>;
  /** Stop background work. Called on graceful shutdown, before the database disconnects. */
  stopJobs?: () => void | Promise<void>;
};
