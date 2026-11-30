import { prisma } from '../common/db/prisma';
import type { Logger } from '../common/logger';

/** Idempotency results are replayable for 24 hours. */
export const IDEMPOTENCY_KEY_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Dead sessions (expired or revoked) are kept for 30 days for investigations, then purged. */
export const DEAD_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** One pass of housekeeping. Safe to run concurrently on several instances. */
export async function runMaintenance(
  now: Date = new Date(),
): Promise<{ idempotencyKeys: number; sessions: number }> {
  const idempotencyCutoff = new Date(now.getTime() - IDEMPOTENCY_KEY_RETENTION_MS);
  const sessionCutoff = new Date(now.getTime() - DEAD_SESSION_RETENTION_MS);

  const [idempotencyKeys, sessions] = await Promise.all([
    prisma.idempotencyKey.deleteMany({ where: { createdAt: { lt: idempotencyCutoff } } }),
    prisma.session.deleteMany({
      where: { OR: [{ expiresAt: { lt: sessionCutoff } }, { revokedAt: { lt: sessionCutoff } }] },
    }),
  ]);
  return { idempotencyKeys: idempotencyKeys.count, sessions: sessions.count };
}

const INTERVAL_MS = 60 * 60 * 1000;
let timer: NodeJS.Timeout | null = null;

export function startMaintenanceJob(logger: Logger): void {
  if (timer) return;
  const tick = () => {
    runMaintenance()
      .then((result) => logger.debug(result, 'maintenance pass finished'))
      .catch((error: unknown) => logger.error({ err: error }, 'maintenance pass failed'));
  };
  timer = setInterval(tick, INTERVAL_MS);
  timer.unref();
  tick();
}

export function stopMaintenanceJob(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
