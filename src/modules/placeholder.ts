import { Router } from 'express';
import { NotImplementedError } from '../common/errors';

/**
 * Router for a module that is registered but not built yet: every request is answered with
 * `501 NOT_IMPLEMENTED` in the standard error envelope. Replace it with the real router.
 */
export function createPlaceholderRouter(moduleName: string): Router {
  const router = Router();
  router.use((_req, _res, next) => {
    next(new NotImplementedError(`The ${moduleName} module is not implemented yet`));
  });
  return router;
}
