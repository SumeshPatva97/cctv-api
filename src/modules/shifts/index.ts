import type { ModuleDefinition } from '../module.types';
import { shiftsRouter } from './shifts.routes';

export const shiftsModule: ModuleDefinition = {
  name: 'shifts',
  basePath: '/shifts',
  router: shiftsRouter,
};
