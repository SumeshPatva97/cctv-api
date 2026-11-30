import type { ModuleDefinition } from '../module.types';
import { attendanceRouter } from './attendance.routes';

export const attendanceModule: ModuleDefinition = {
  name: 'attendance',
  basePath: '/attendance',
  router: attendanceRouter,
};
