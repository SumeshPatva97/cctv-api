import type { Request, RequestHandler } from 'express';
import { MemoryStore, rateLimit, type Store } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { config } from '../../config';
import { resetEphemeralState } from '../auth/ephemeral';
import { RateLimitedError } from '../errors';
import { getRedis } from '../redis';

/**
 * Rate limiting. Counters live in memory by default and in Redis when REDIS_URL is set
 * (required as soon as more than one API instance runs). If Redis is unreachable the limiter
 * fails OPEN — attendance must keep working — while account lockout still protects logins.
 */

export type RateLimitKey = 'ip' | 'user' | ((req: Request) => string);

export type RateLimiterOptions = {
  /** Unique name; also the Redis key prefix (`rl:<name>:`). */
  name: string;
  windowSeconds: number;
  /** Maximum requests per key per window. */
  limit: number;
  /** `ip` (default), `user` (authenticated user id, falling back to IP) or a custom key function. */
  key?: RateLimitKey;
  message?: string;
  /** Count only responses with status >= 400 (e.g. failed logins). */
  skipSuccessfulRequests?: boolean;
};

const limiters = new Map<string, { handler: RequestHandler; store: Store }>();

function keyGenerator(key: RateLimitKey): (req: Request) => string {
  if (typeof key === 'function') return key;
  return (req) => {
    const ip = req.ip ?? 'unknown';
    if (key === 'user') return req.principal ? `user:${req.principal.userId}` : `ip:${ip}`;
    return `ip:${ip}`;
  };
}

function createStore(name: string): Store {
  const redis = getRedis();
  if (!redis) return new MemoryStore();
  return new RedisStore({
    prefix: `rl:${name}:`,
    sendCommand: (command: string, ...args: string[]) => redis.call(command, ...args) as Promise<RedisReply>,
  });
}

/**
 * Creates (or returns the already created) limiter with this name. Over the limit it responds
 * `429 RATE_LIMITED` with a `Retry-After` header through the standard error envelope.
 */
export function createRateLimiter(options: RateLimiterOptions): RequestHandler {
  const existing = limiters.get(options.name);
  if (existing) return existing.handler;

  const store = createStore(options.name);
  const windowMs = options.windowSeconds * 1000;
  const handler = rateLimit({
    windowMs,
    limit: options.limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    store,
    passOnStoreError: true,
    skipSuccessfulRequests: options.skipSuccessfulRequests ?? false,
    keyGenerator: keyGenerator(options.key ?? 'ip'),
    handler: (req, _res, next) => {
      const info = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit;
      const resetAt = info?.resetTime?.getTime() ?? Date.now() + windowMs;
      next(new RateLimitedError((resetAt - Date.now()) / 1000, options.message));
    },
  });
  limiters.set(options.name, { handler, store });
  return handler;
}

type PresetOverrides = Partial<Pick<RateLimiterOptions, 'limit' | 'windowSeconds'>>;

/** Login attempts per IP (RATE_LIMIT_LOGIN_MAX per RATE_LIMIT_LOGIN_WINDOW_SECONDS). */
export function loginRateLimiter(overrides: PresetOverrides = {}): RequestHandler {
  return createRateLimiter({
    name: 'login',
    windowSeconds: config.RATE_LIMIT_LOGIN_WINDOW_SECONDS,
    limit: config.RATE_LIMIT_LOGIN_MAX,
    key: 'ip',
    message: 'Too many sign-in attempts; please retry later',
    ...overrides,
  });
}

/** CSV exports: 10 per minute per user. */
export function exportRateLimiter(overrides: PresetOverrides = {}): RequestHandler {
  return createRateLimiter({ name: 'exports', windowSeconds: 60, limit: 10, key: 'user', ...overrides });
}

/** Camera connection tests: 10 per minute per user. */
export function cameraTestRateLimiter(overrides: PresetOverrides = {}): RequestHandler {
  return createRateLimiter({ name: 'camera-test', windowSeconds: 60, limit: 10, key: 'user', ...overrides });
}

/** Stream-session issuance: 30 per minute per user. */
export function streamSessionRateLimiter(overrides: PresetOverrides = {}): RequestHandler {
  return createRateLimiter({
    name: 'stream-session',
    windowSeconds: 60,
    limit: 30,
    key: 'user',
    ...overrides,
  });
}

/**
 * Clears every in-memory counter, including the sign-in state of `common/auth/ephemeral`.
 * Test helper; a no-op for Redis-backed stores.
 */
export async function resetRateLimiters(): Promise<void> {
  resetEphemeralState();
  for (const { store } of limiters.values()) {
    if (store instanceof MemoryStore) await store.resetAll();
  }
}
