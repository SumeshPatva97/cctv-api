import type { Logger } from '../common/logger';
import { modules } from '../modules';
import { startMaintenanceJob, stopMaintenanceJob } from './maintenance';

/**
 * Background work of the process: kernel housekeeping plus whatever each module registers
 * through `startJobs` / `stopJobs` in the module registry. Jobs run in-process (no Redis
 * needed); they must tolerate several API instances running the same job.
 */
export async function startJobs(logger: Logger): Promise<void> {
  startMaintenanceJob(logger);
  for (const module of modules) {
    if (!module.startJobs) continue;
    await module.startJobs({ logger: logger.child({ module: module.name }) });
    logger.info({ module: module.name }, 'module jobs started');
  }
}

export async function stopJobs(logger: Logger): Promise<void> {
  stopMaintenanceJob();
  for (const module of [...modules].reverse()) {
    if (!module.stopJobs) continue;
    try {
      await module.stopJobs();
    } catch (error) {
      logger.error({ err: error, module: module.name }, 'failed to stop module jobs');
    }
  }
}
