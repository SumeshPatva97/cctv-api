import { logger } from '../logger';
import { getRedis } from '../redis';

/**
 * Short-lived security state that has no table of its own: single-use markers (a TOTP code, an
 * MFA token) and failure counters for sign-in attempts on addresses that have no account.
 *
 * Like the rate limiter it lives in memory by default and in Redis when REDIS_URL is set —
 * required as soon as more than one API instance runs, otherwise each instance keeps its own
 * state. If Redis is unreachable the in-memory copy is used, so a check is never skipped.
 */

type Entry = { value: number; expiresAt: number };

const MAX_ENTRIES = 50_000;
const memory = new Map<string, Entry>();

function live(key: string, now: number): Entry | undefined {
  const entry = memory.get(key);
  if (entry && entry.expiresAt <= now) {
    memory.delete(key);
    return undefined;
  }
  return entry;
}

function remember(key: string, entry: Entry, now: number): void {
  if (memory.size >= MAX_ENTRIES && !memory.has(key)) {
    for (const [other, stored] of memory) if (stored.expiresAt <= now) memory.delete(other);
    // Still full: drop the oldest insertions (a Map iterates in insertion order).
    for (const other of memory.keys()) {
      if (memory.size < MAX_ENTRIES) break;
      memory.delete(other);
    }
  }
  memory.set(key, entry);
}

async function viaRedis<T>(
  run: (redis: NonNullable<ReturnType<typeof getRedis>>) => Promise<T>,
): Promise<T | undefined> {
  const redis = getRedis();
  if (!redis) return undefined;
  try {
    return await run(redis);
  } catch (error) {
    logger.warn({ err: error }, 'redis unavailable for security state; using process memory');
    return undefined;
  }
}

const redisKey = (key: string) => `sec:${key}`;

/** True the first time `key` is seen within `ttlSeconds`, false on every later call. */
export async function consumeOnce(key: string, ttlSeconds: number): Promise<boolean> {
  const shared = await viaRedis((redis) => redis.set(redisKey(key), '1', 'EX', ttlSeconds, 'NX'));
  if (shared !== undefined) return shared === 'OK';

  const now = Date.now();
  if (live(key, now)) return false;
  remember(key, { value: 1, expiresAt: now + ttlSeconds * 1000 }, now);
  return true;
}

/** Adds one to a counter that expires `ttlSeconds` after its last increment. Returns the new value. */
export async function increment(key: string, ttlSeconds: number): Promise<number> {
  const shared = await viaRedis(async (redis) => {
    const value = await redis.incr(redisKey(key));
    await redis.expire(redisKey(key), ttlSeconds);
    return value;
  });
  if (shared !== undefined) return shared;

  const now = Date.now();
  const value = (live(key, now)?.value ?? 0) + 1;
  remember(key, { value, expiresAt: now + ttlSeconds * 1000 }, now);
  return value;
}

/** Sets a marker for `ttlSeconds`. */
export async function mark(key: string, ttlSeconds: number): Promise<void> {
  const shared = await viaRedis((redis) => redis.set(redisKey(key), '1', 'EX', ttlSeconds));
  if (shared !== undefined) return;
  const now = Date.now();
  remember(key, { value: 1, expiresAt: now + ttlSeconds * 1000 }, now);
}

/** Seconds until the marker / counter expires; 0 when it does not exist. */
export async function secondsLeft(key: string): Promise<number> {
  const shared = await viaRedis((redis) => redis.pttl(redisKey(key)));
  if (shared !== undefined) return shared > 0 ? Math.ceil(shared / 1000) : 0;
  const now = Date.now();
  const entry = live(key, now);
  return entry ? Math.ceil((entry.expiresAt - now) / 1000) : 0;
}

export async function forget(key: string): Promise<void> {
  const shared = await viaRedis((redis) => redis.del(redisKey(key)));
  if (shared !== undefined) return;
  memory.delete(key);
}

/** Clears the in-memory state. Test helper (called with `resetRateLimiters`). */
export function resetEphemeralState(): void {
  memory.clear();
}

// ───────────────────────── per-key serialization ─────────────────────────

const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `task` after every earlier task with the same key has finished (first in, first out,
 * within this process). Used to evaluate the sign-in attempts on one account one at a time, so
 * a burst of parallel guesses cannot all be checked before the lockout engages.
 */
export function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.catch(() => undefined);
  queues.set(key, settled);
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return run;
}
