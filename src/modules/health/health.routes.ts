import { Router } from 'express';
import { prisma } from '../../common/db/prisma';
import { logger } from '../../common/logger';
import { checkRedis } from '../../common/redis';
import { z } from '../../common/validation';
import { checkStreamingGateway } from '../../integrations/streaming/gateway-health';

export const liveResponseSchema = z.object({ status: z.literal('ok') }).openapi('HealthLive');

const dependencyChecks = {
  redis: z.enum(['ok', 'error', 'disabled']),
  streaming: z.enum(['ok', 'degraded', 'disabled']),
};

/** 200: the database answers. Redis and the media gateway are reported, never decisive. */
export const readyResponseSchema = z
  .object({
    status: z.literal('ok'),
    checks: z.object({ database: z.literal('ok'), ...dependencyChecks }),
  })
  .openapi('HealthReady');

/** 503: the database is down. */
export const unavailableResponseSchema = z
  .object({
    status: z.literal('unavailable'),
    checks: z.object({ database: z.literal('error'), ...dependencyChecks }),
  })
  .openapi('HealthUnavailable');

const DATABASE_TIMEOUT_MS = 2_000;

async function checkDatabase(): Promise<'ok' | 'error'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('database health check timed out')), DATABASE_TIMEOUT_MS);
      }),
    ]);
    return 'ok';
  } catch (error) {
    logger.error({ err: error }, 'database health check failed');
    return 'error';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** /health — outside /api/v1, unauthenticated, used by load balancers and Docker. */
export const healthRouter = Router();

healthRouter.get('/live', (_req, res) => {
  res.json({ status: 'ok' });
});

/**
 * 503 only when the database is down. Redis (optional; rate limiting fails open) and the
 * media gateway are reported but never take the API out of rotation.
 */
healthRouter.get('/ready', async (_req, res) => {
  const [database, redis, streaming] = await Promise.all([
    checkDatabase(),
    checkRedis(),
    checkStreamingGateway(),
  ]);
  const ready = database === 'ok';
  res.setHeader('Cache-Control', 'no-store');
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ok' : 'unavailable',
    checks: { database, redis, streaming },
  });
});
