import type { ModuleDefinition } from '../module.types';
import { camerasRouter } from './cameras.routes';

export const camerasModule: ModuleDefinition = {
  name: 'cameras',
  basePath: '/cameras',
  router: camerasRouter,
};
