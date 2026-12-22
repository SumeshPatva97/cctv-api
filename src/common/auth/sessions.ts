import { randomUUID } from 'node:crypto';
import type { Session } from '@prisma/client';
import type { DbClient } from '../db/prisma';
import {
  REFRESH_TOKEN_TTL_SECONDS,
  SESSION_ABSOLUTE_TTL_SECONDS,
  generateRefreshToken,
  hashRefreshToken,
} from './tokens';

/**
 * Login sessions (`sessions` table). The refresh token is opaque; only
 * HMAC-SHA256(AUTH_REFRESH_SECRET, token) is stored.
 *
 * Revocation is a database write, and every request re-reads its session, so it is effective
 * immediately. Callers must ALSO drop the live sockets after their transaction commits:
 * `realtime.disconnectSession(id)` / `realtime.disconnectUser(userId)`.
 */

export type SessionMeta = { ipAddress?: string | null; userAgent?: string | null };

/** Expiry after a (re)issue: sliding 7 days, capped at 30 days after the session was created. */
export function nextSessionExpiry(createdAt: Date, now: Date = new Date()): Date {
  const sliding = now.getTime() + REFRESH_TOKEN_TTL_SECONDS * 1000;
  const absolute = createdAt.getTime() + SESSION_ABSOLUTE_TTL_SECONDS * 1000;
  return new Date(Math.min(sliding, absolute));
}

export async function createSession(
  db: DbClient,
  input: { userId: string; organizationId: string } & SessionMeta,
): Promise<{ session: Session; refreshToken: string }> {
  const id = randomUUID();
  const refreshToken = generateRefreshToken(id);
  const now = new Date();
  const session = await db.session.create({
    data: {
      id,
      userId: input.userId,
      organizationId: input.organizationId,
      refreshTokenHash: hashRefreshToken(refreshToken),
      userAgent: input.userAgent?.slice(0, 512) ?? null,
      ipAddress: input.ipAddress ?? null,
      expiresAt: nextSessionExpiry(now, now),
      lastUsedAt: now,
    },
  });
  return { session, refreshToken };
}

/** Revokes one session. Returns false when it was already revoked or does not exist. */
export async function revokeSession(db: DbClient, sessionId: string, reason: string): Promise<boolean> {
  const result = await db.session.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
  return result.count > 0;
}

/**
 * Revokes every live session of a user (optionally keeping one, e.g. the caller's current
 * session after a password change). Returns the ids of the sessions that were revoked.
 */
export async function revokeUserSessions(
  db: DbClient,
  userId: string,
  reason: string,
  options: { exceptSessionId?: string } = {},
): Promise<string[]> {
  const sessions = await db.session.findMany({
    where: {
      userId,
      revokedAt: null,
      ...(options.exceptSessionId ? { id: { not: options.exceptSessionId } } : {}),
    },
    select: { id: true },
  });
  if (sessions.length === 0) return [];
  const ids = sessions.map((session) => session.id);
  await db.session.updateMany({
    where: { id: { in: ids }, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
  return ids;
}
