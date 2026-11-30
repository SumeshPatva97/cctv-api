import type { ModuleDefinition } from '../module.types';
import { reportsRouter } from './reports.routes';

export const reportsModule: ModuleDefinition = {
  name: 'reports',
  basePath: '/reports',
  router: reportsRouter,
};
