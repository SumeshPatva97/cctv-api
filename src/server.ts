import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from './app';
import { prisma } from './common/db/prisma';
import { logger } from './common/logger';
import { closeRedis } from './common/redis';
import { config } from './config';
import { startJobs, stopJobs } from './jobs';
import { realtime } from './realtime';

const SHUTDOWN_TIMEOUT_MS = 10_000;

export type RunningServer = { server: Server; port: number; close: () => Promise<void> };

/** Starts HTTP + Socket.IO + background jobs. Used by the entrypoint below and by tests. */
export async function startServer(options: { port?: number; jobs?: boolean } = {}): Promise<RunningServer> {
  const app = createApp();
  const server = createServer(app);
  realtime.attach(server);

  const port = options.port ?? config.PORT;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const boundPort = (server.address() as AddressInfo).port;

  const jobsEnabled = options.jobs ?? true;
  if (jobsEnabled) await startJobs(logger);

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      if (jobsEnabled) await stopJobs(logger);
      // Closing the hub also closes the underlying HTTP server and its connections.
      await realtime.close();
      if (server.listening) {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
      await closeRedis();
      await prisma.$disconnect();
    })();
    return closing;
  };

  return { server, port: boundPort, close };
}

async function main(): Promise<void> {
  // Fail fast when the database is unreachable instead of serving 500s.
  await prisma.$connect();
  const running = await startServer();
  logger.info(
    {
      port: running.port,
      streaming: config.STREAMING_ENABLED,
      redis: Boolean(config.REDIS_URL),
    },
    'cctv-api listening',
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    const timer = setTimeout(() => {
      logger.error('graceful shutdown timed out; exiting');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref();
    running
      .close()
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        logger.error({ err: error }, 'shutdown failed');
        process.exit(1);
      });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    logger.error({ err: reason }, 'unhandled promise rejection');
  });
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'uncaught exception; exiting');
    process.exit(1);
  });
}

if (require.main === module) {
  main().catch((error: unknown) => {
    logger.fatal({ err: error }, 'failed to start');
    process.exit(1);
  });
}
