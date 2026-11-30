import type { ModuleDefinition } from '../module.types';
import { employeesRouter } from './employees.routes';

export const employeesModule: ModuleDefinition = {
  name: 'employees',
  basePath: '/employees',
  router: employeesRouter,
};
