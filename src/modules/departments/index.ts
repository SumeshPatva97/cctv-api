import type { ModuleDefinition } from '../module.types';
import { departmentsRouter } from './departments.routes';

export const departmentsModule: ModuleDefinition = {
  name: 'departments',
  basePath: '/departments',
  router: departmentsRouter,
};
