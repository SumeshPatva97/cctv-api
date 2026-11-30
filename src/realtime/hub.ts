import type { Server as HttpServer } from 'node:http';
import { Server as SocketServer, type DefaultEventsMap, type Socket } from 'socket.io';
import { authenticateAccessToken } from '../common/auth/authenticate';
import { ACCESS_COOKIE, parseCookieHeader } from '../common/auth/cookies';
import type { Principal } from '../common/auth/principal';
import { prisma } from '../common/db/prisma';
import { AppError } from '../common/errors';
import { logger } from '../common/logger';
import { isAllowedOrigin } from '../common/middleware/csrf';
import { config } from '../config';
import { rooms, roomsForPrincipal } from './rooms';

/**
 * Realtime hub (Socket.IO, path /socket.io).
 *
 * - Authenticated with the `cctv_at` cookie at handshake; rejected with `connect_error`
 *   message `UNAUTHENTICATED` (or `SESSION_REVOKED`, `PASSWORD_CHANGE_REQUIRED`,
 *   `MFA_ENROLLMENT_REQUIRED`) otherwise.
 * - Rooms are assigned server-side from the principal (see rooms.ts).
 * - Events are invalidation hints only — never credentials, RTSP URLs, video or personal data.
 * - Works without a running server: every emit/disconnect is a no-op until `attach()` is called
 *   (unit tests, scripts, jobs).
 *
 * Single-instance for now: running several API replicas requires the Socket.IO Redis adapter.
 */

type SocketData = { principal: Principal };
type AppSocket = Socket<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;
type AppServer = SocketServer<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>;

const SESSION_SWEEP_INTERVAL_MS = 30_000;

let io: AppServer | null = null;
let sweepTimer: NodeJS.Timeout | null = null;

async function authenticateSocket(socket: AppSocket): Promise<Principal> {
  const cookies = parseCookieHeader(socket.handshake.headers.cookie);
  const auth = await authenticateAccessToken(cookies[ACCESS_COOKIE]);
  if (auth.user.mustChangePassword)
    throw new AppError('PASSWORD_CHANGE_REQUIRED', 'PASSWORD_CHANGE_REQUIRED');
  if (auth.mfaEnrollmentRequired) throw new AppError('MFA_ENROLLMENT_REQUIRED', 'MFA_ENROLLMENT_REQUIRED');
  return auth.principal;
}

/**
 * Belt and braces for revocations that did not go through this process (another instance, a
 * direct database change, plain expiry): periodically re-validate the sessions of connected
 * sockets and disconnect the dead ones.
 */
async function sweepSessions(): Promise<void> {
  if (!io) return;
  const sockets = await io.fetchSockets();
  const sessionIds = [...new Set(sockets.map((socket) => socket.data.principal.sessionId))];
  if (sessionIds.length === 0) return;

  const live = await prisma.session.findMany({
    where: {
      id: { in: sessionIds },
      revokedAt: null,
      expiresAt: { gt: new Date() },
      user: { status: 'ACTIVE' },
    },
    select: { id: true },
  });
  const liveIds = new Set(live.map((session) => session.id));
  for (const sessionId of sessionIds) {
    if (!liveIds.has(sessionId)) io.in(rooms.session(sessionId)).disconnectSockets(true);
  }
}

function attach(httpServer: HttpServer): AppServer {
  if (io) throw new Error('Realtime hub is already attached');

  const server: AppServer = new SocketServer(httpServer, {
    path: '/socket.io',
    serveClient: false,
    cors: { origin: [...config.APP_ORIGIN], credentials: true },
    // CORS does not apply to WebSocket upgrades — check the Origin of every handshake ourselves.
    allowRequest: (req, callback) => {
      const origin = req.headers.origin;
      callback(null, origin === undefined || isAllowedOrigin(origin));
    },
  });

  server.use((socket, next) => {
    authenticateSocket(socket)
      .then((principal) => {
        socket.data.principal = principal;
        next();
      })
      .catch((error: unknown) => {
        if (error instanceof AppError) {
          next(new Error(error.code));
          return;
        }
        logger.error({ err: error }, 'socket authentication failed unexpectedly');
        next(new Error('INTERNAL_ERROR'));
      });
  });

  server.on('connection', (socket) => {
    const principal = socket.data.principal;
    void socket.join(roomsForPrincipal(principal));
    logger.debug({ userId: principal.userId, socketId: socket.id }, 'socket connected');
  });

  io = server;
  sweepTimer = setInterval(() => {
    sweepSessions().catch((error: unknown) => logger.warn({ err: error }, 'socket session sweep failed'));
  }, SESSION_SWEEP_INTERVAL_MS);
  sweepTimer.unref();
  return server;
}

async function close(): Promise<void> {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  const server = io;
  io = null;
  if (server) await server.close();
}

/** Sends `event` to every socket of one user. */
function emitToUser(userId: string, event: string, payload: unknown): void {
  io?.to(rooms.user(userId)).emit(event, payload);
}

/** Sends `event` to a room built with the `rooms` helpers (or to several rooms at once). */
function emitToRoom(room: string | string[], event: string, payload: unknown): void {
  io?.to(room).emit(event, payload);
}

/** Closes every socket of the user (all sessions). Clients reconnect and re-authenticate. */
function disconnectUser(userId: string): void {
  io?.in(rooms.user(userId)).disconnectSockets(true);
}

/** Closes every socket of one login session (call on logout / revocation). */
function disconnectSession(sessionId: string): void {
  io?.in(rooms.session(sessionId)).disconnectSockets(true);
}

/** Names of the rooms a socket id is in (diagnostics/tests). */
function roomsOfSocket(socketId: string): string[] {
  const socket = io?.sockets.sockets.get(socketId);
  return socket ? [...socket.rooms].filter((room) => room !== socketId) : [];
}

export const realtime = {
  attach,
  close,
  emitToUser,
  emitToRoom,
  disconnectUser,
  disconnectSession,
  sweepSessions,
  roomsOfSocket,
  rooms,
};
