import Redis from 'ioredis';
import { config } from '../config';
import { logger } from './logger';

/**
 * Redis is OPTIONAL. Without REDIS_URL everything runs in-process (single API instance);
 * with it, rate-limit counters are shared between instances.
 */
let client: Redis | null = null;

export function isRedisEnabled(): boolean {
  return Boolean(config.REDIS_URL);
}

/** Shared ioredis client, or null when REDIS_URL is not configured. */
export function getRedis(): Redis | null {
  if (!config.REDIS_URL) return null;
  if (!client) {
    client = new Redis(config.REDIS_URL, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true,
      connectTimeout: 5_000,
    });
    client.on('error', (error) => logger.warn({ err: error }, 'redis error'));
  }
  return client;
}

/** "ok" | "error" when Redis is configured, "disabled" otherwise. */
export async function checkRedis(): Promise<'ok' | 'error' | 'disabled'> {
  const redis = getRedis();
  if (!redis) return 'disabled';
  try {
    const reply = await Promise.race([
      redis.ping(),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('redis ping timeout')), 1_500),
      ),
    ]);
    return reply === 'PONG' ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

export async function closeRedis(): Promise<void> {
  if (!client) return;
  const closing = client;
  client = null;
  try {
    await closing.quit();
  } catch {
    closing.disconnect();
  }
}
