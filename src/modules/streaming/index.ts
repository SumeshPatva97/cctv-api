import type { ModuleDefinition } from '../module.types';
import { mediamtxInternalRouter, streamingRouter } from './streaming.routes';

export const streamingModule: ModuleDefinition = {
  name: 'streaming',
  basePath: '/stream-sessions',
  router: streamingRouter,
};

/** Internal, non-/api/v1 router for the media gateway (shared-secret protected). */
export const streamingInternalModule: ModuleDefinition = {
  name: 'streaming-internal',
  mount: 'root',
  basePath: '/internal/mediamtx',
  router: mediamtxInternalRouter,
};
