import type { ModuleDefinition } from '../module.types';
import { dashboardRouter } from './dashboard.routes';

export const dashboardModule: ModuleDefinition = {
  name: 'dashboard',
  basePath: '/dashboard',
  router: dashboardRouter,
};
