import { attendanceModule } from './attendance';
import { auditModule } from './audit';
import { authModule } from './auth';
import { camerasModule } from './cameras';
import { dashboardModule } from './dashboard';
import { departmentsModule } from './departments';
import { employeesModule } from './employees';
import { healthModule } from './health';
import type { ModuleDefinition } from './module.types';
import { organizationModule } from './organization';
import { permissionsModule } from './permissions';
import { reportsModule } from './reports';
import { rolesModule } from './roles';
import { shiftsModule } from './shifts';
import { sitesModule } from './sites';
import { streamingInternalModule, streamingModule } from './streaming';
import { usersModule } from './users';

/**
 * The module registry — the ONLY place the application shell learns about feature modules.
 * `app.ts` mounts each router, `server.ts` runs the jobs, the OpenAPI generator collects the
 * endpoint descriptions. Every module of the first release is already listed here, so building
 * one means editing only its own directory (`src/modules/<name>/`).
 */
export const modules: readonly ModuleDefinition[] = [
  // Phase A — foundation + identity
  healthModule,
  authModule,
  organizationModule,
  sitesModule,
  usersModule,
  rolesModule,
  permissionsModule,
  auditModule,
  // Workforce
  departmentsModule,
  employeesModule,
  shiftsModule,
  attendanceModule,
  dashboardModule,
  reportsModule,
  // Cameras & streaming
  camerasModule,
  streamingModule,
  streamingInternalModule,
];

export type { JobContext, ModuleDefinition } from './module.types';
