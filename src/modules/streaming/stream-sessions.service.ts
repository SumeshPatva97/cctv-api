import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import type { UserAccessChange } from '../../common/auth/access-events';
import { buildAuthContext, loadUserForAuth } from '../../common/auth/authenticate';
import type { Principal } from '../../common/auth/principal';
import { cameraScopeWhere, isCameraInScope } from '../../common/auth/scope';
import { requestContext } from '../../common/context/request-context';
import { randomToken, safeEqual, sha256Hex } from '../../common/crypto';
import { prisma, type DbClient } from '../../common/db/prisma';
import { ConflictError, ForbiddenError, NotFoundError, StreamingUnavailableError } from '../../common/errors';
import { runInBackground } from '../../integrations/streaming/background';
import { CAMERA_PATH_PREFIX } from '../../integrations/streaming/connection-probe';
import { isGatewayError } from '../../integrations/streaming/errors';
import { CONTROL_USERNAME, HOOK_USERNAME, getStreaming } from '../../integrations/streaming/runtime';
import { realtime } from '../../realtime';
import { gatewayAuthBodySchema, type StreamSessionDto } from './streaming.schema';

/**
 * Stream sessions: short-lived permission for ONE user to watch ONE camera.
 *
 *   issue      POST /cameras/:id/stream-session → opaque token (only its SHA-256 is stored) and
 *              the WHEP URL `…/<camera path>/whep?sid=<session id>`.
 *   authorize  The gateway asks the auth hook for every WHEP POST. We allow a `read` over
 *              `webrtc` for a live token on exactly that camera path AND only when the URL
 *              still carries the session's own `sid` — so every viewer the gateway holds is
 *              labelled with the stream session that authorized it.
 *   expire     We answer with `expireAt`; the gateway closes the viewer at that instant itself.
 *   revoke     Mark the row revoked (the hook then denies new viewers), emit
 *              `stream.session_revoked`, and kick the live viewers: list the gateway's sessions
 *              and kick those whose path + `sid` belong to the revoked session. Because the
 *              label lives in the gateway, this works after an API restart and on any instance,
 *              without storing gateway session ids (there is no column for them).
 *   sweep      Marks expired rows, deletes old ones, and kicks any gateway viewer that no live
 *              stream session accounts for (safety net for races and missed kicks).
 *   sign-out   A stream session ends with the login session that asked for it (`issuedBy`).
 */

/** Rows are kept this long after expiry (the audit log keeps `camera.stream_started` forever). */
export const STREAM_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `reason` of `stream.session_revoked` / `stream_sessions.revoked_reason`. */
export type StreamRevocationReason =
  | 'revoked_by_user'
  | 'revoked_by_admin'
  | 'camera_disabled'
  | 'camera_deleted'
  | 'camera_moved'
  | 'assignment_removed'
  | 'user_disabled'
  | 'permissions_changed'
  | 'sessions_revoked'
  | 'password_reset'
  | 'signed_out';

export type RevokedStreamSession = { id: string; cameraId: string; userId: string; streamPath: string };

const sidOf = (query: string): string | null => new URLSearchParams(query).get('sid');

/**
 * Which login session asked for which stream session, so that signing out ends exactly the
 * streams of that login session. `stream_sessions` has no column for it (docs/STREAMING.md §17),
 * so the link is kept in this process, for as long as the stream session can live.
 *
 * It fails closed: a stream session whose issuer is not known here (issued before a restart,
 * or by another API instance) is ended by ANY sign-out of its user — the viewer on a device
 * that is still signed in simply asks for a new one.
 */
const issuedBy = new Map<string, { loginSessionId: string; expiresAt: number }>();

function rememberIssuer(streamSessionId: string, loginSessionId: string, expiresAt: Date): void {
  const now = Date.now();
  for (const [id, entry] of issuedBy) if (entry.expiresAt <= now) issuedBy.delete(id);
  issuedBy.set(streamSessionId, { loginSessionId, expiresAt: expiresAt.getTime() });
}

/** Test helper: behave like a freshly started process (no issuer is known). */
export function forgetStreamSessionIssuers(): void {
  issuedBy.clear();
}

// ───────────────────────── issue ─────────────────────────

export async function issueStreamSession(principal: Principal, cameraId: string): Promise<StreamSessionDto> {
  const streaming = getStreaming();
  // Checked first: with streaming disabled nothing below may run, least of all a gateway call.
  if (!streaming.enabled) throw new StreamingUnavailableError('Live view is not enabled on this server');

  const scope = cameraScopeWhere(principal, 'cameras:view_live');
  if (!scope) throw new ForbiddenError();
  const camera = await prisma.camera.findFirst({
    where: { AND: [scope, { id: cameraId }] },
    select: { id: true, status: true, streamPath: true },
  });
  if (!camera) throw new NotFoundError('Camera not found');
  if (camera.status === 'DISABLED') throw new ConflictError('This camera is disabled');

  try {
    await streaming.gateway.info();
  } catch (error) {
    if (isGatewayError(error)) throw new StreamingUnavailableError();
    throw error;
  }

  const id = randomUUID();
  // base64url: never contains ":" (the gateway would split such a token into user/password).
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + streaming.sessionTtlSeconds * 1000);

  await prisma.$transaction(async (tx) => {
    await tx.streamSession.create({
      data: {
        id,
        organizationId: principal.organizationId,
        cameraId: camera.id,
        userId: principal.userId,
        tokenHash: sha256Hex(token),
        ipAddress: requestContext.get()?.ipAddress ?? null,
        expiresAt,
      },
    });
    await audit.record(tx, {
      action: 'camera.stream_started',
      entityType: 'camera',
      entityId: camera.id,
      metadata: { streamSessionId: id, expiresAt },
    });
  });

  rememberIssuer(id, principal.sessionId, expiresAt);

  return {
    sessionId: id,
    cameraId: camera.id,
    protocol: 'WHEP',
    whepUrl: `${streaming.whepBaseUrl}/${camera.streamPath}/whep?sid=${id}`,
    token,
    expiresAt: expiresAt.toISOString(),
    iceServers: streaming.iceServers.map((server) => ({ ...server, urls: [...server.urls] })),
  };
}

// ───────────────────────── revoke ─────────────────────────

/**
 * Marks every live session matching `where` as revoked. Database only — pass the transaction
 * of the change that causes the revocation, then call `announceRevocations` after it commits.
 */
export async function revokeStreamSessions(
  db: DbClient,
  where: Prisma.StreamSessionWhereInput,
  reason: StreamRevocationReason,
  now: Date = new Date(),
): Promise<RevokedStreamSession[]> {
  const sessions = await db.streamSession.findMany({
    where: { AND: [where, { revokedAt: null, expiresAt: { gt: now } }] },
    select: { id: true, cameraId: true, userId: true, camera: { select: { streamPath: true } } },
  });
  if (sessions.length === 0) return [];
  await db.streamSession.updateMany({
    where: { id: { in: sessions.map((session) => session.id) }, revokedAt: null },
    data: { revokedAt: now, revokedReason: reason },
  });
  return sessions.map((session) => ({
    id: session.id,
    cameraId: session.cameraId,
    userId: session.userId,
    streamPath: session.camera.streamPath,
  }));
}

/** Kicks the gateway viewers that belong to the given stream sessions. Returns how many. */
export async function kickViewers(
  targets: ReadonlyArray<Pick<RevokedStreamSession, 'id' | 'streamPath'>>,
): Promise<number> {
  const streaming = getStreaming();
  if (!streaming.enabled || targets.length === 0) return 0;
  const pathBySession = new Map(targets.map((target) => [target.id, target.streamPath]));

  let kicked = 0;
  for (const viewer of await streaming.gateway.listSessions()) {
    const sid = sidOf(viewer.query);
    if (sid === null || pathBySession.get(sid) !== viewer.path) continue;
    if (await streaming.gateway.kickSession(viewer.id)) kicked += 1;
  }
  return kicked;
}

/**
 * After the revoking transaction committed: tell each affected user and kick the viewers in
 * the background (a slow or unreachable gateway must not delay the request; the sweep retries).
 * `kick: false` when the gateway path itself is being removed, which drops every viewer.
 */
export function announceRevocations(
  revoked: readonly RevokedStreamSession[],
  reason: StreamRevocationReason,
  options: { kick?: boolean } = {},
): void {
  if (revoked.length === 0) return;
  for (const session of revoked) {
    realtime.emitToUser(session.userId, 'stream.session_revoked', {
      sessionId: session.id,
      cameraId: session.cameraId,
      reason,
    });
  }
  if (options.kick !== false) runInBackground('stream.kick', () => kickViewers(revoked));
}

/** DELETE /stream-sessions/:sessionId — the owner, or someone who can manage the camera. */
export async function revokeStreamSessionById(principal: Principal, sessionId: string): Promise<void> {
  const session = await prisma.streamSession.findFirst({
    where: { id: sessionId, organizationId: principal.organizationId },
    select: { id: true, userId: true, cameraId: true },
  });
  if (!session) throw new NotFoundError('Stream session not found');
  const isOwner = session.userId === principal.userId;
  if (!isOwner && !(await isCameraInScope(prisma, principal, 'cameras:manage', session.cameraId))) {
    throw new NotFoundError('Stream session not found');
  }

  const reason: StreamRevocationReason = isOwner ? 'revoked_by_user' : 'revoked_by_admin';
  const revoked = await prisma.$transaction(async (tx) => {
    const done = await revokeStreamSessions(tx, { id: session.id }, reason);
    if (done.length > 0) {
      await audit.record(tx, {
        action: 'camera.stream_revoked',
        entityType: 'camera',
        entityId: session.cameraId,
        metadata: { streamSessionId: session.id, reason },
      });
    }
    return done;
  });
  // Already expired or revoked → still 204: the caller's goal ("this session is over") holds.
  announceRevocations(revoked, reason);
}

/**
 * Reaction to `userAccessEvents`: a disabled user, an admin-forced sign-out or a password reset
 * ends all of the user's stream sessions; a role change ends those the user may no longer watch;
 * the end of one login session (sign-out) ends the stream sessions that login session asked for.
 */
export async function handleUserAccessChange(change: UserAccessChange): Promise<void> {
  const now = new Date();
  const live = await prisma.streamSession.findMany({
    where: { userId: change.userId, revokedAt: null, expiresAt: { gt: now } },
    select: { id: true, cameraId: true },
  });
  if (live.length === 0) return;

  let revokeIds = live.map((session) => session.id);
  let reason: StreamRevocationReason =
    change.reason === 'user_disabled'
      ? 'user_disabled'
      : change.reason === 'password_reset'
        ? 'password_reset'
        : 'sessions_revoked';

  if (change.reason === 'signed_out') {
    reason = 'signed_out';
    const ended = change.sessionId;
    if (ended !== undefined) {
      revokeIds = revokeIds.filter((id) => {
        const issuer = issuedBy.get(id)?.loginSessionId;
        return issuer === undefined || issuer === ended;
      });
    }
  }

  if (change.reason === 'roles_changed' || change.reason === 'role_updated') {
    reason = 'permissions_changed';
    const user = await loadUserForAuth(prisma, change.userId);
    if (user && user.status === 'ACTIVE') {
      const { principal } = buildAuthContext(user, 'stream-session-review');
      const scope = cameraScopeWhere(principal, 'cameras:view_live');
      const stillVisible = scope
        ? new Set(
            (
              await prisma.camera.findMany({
                where: { AND: [scope, { id: { in: live.map((session) => session.cameraId) } }] },
                select: { id: true },
              })
            ).map((camera) => camera.id),
          )
        : new Set<string>();
      revokeIds = live.filter((session) => !stillVisible.has(session.cameraId)).map((session) => session.id);
    }
  }
  if (revokeIds.length === 0) return;

  const revoked = await revokeStreamSessions(prisma, { id: { in: revokeIds } }, reason, now);
  announceRevocations(revoked, reason);
}

// ───────────────────────── gateway auth hook ─────────────────────────

export type GatewayAuthDecision = { allow: false } | { allow: true; body: { expireAt?: string } };

const DENY: GatewayAuthDecision = { allow: false };

function basicCredentials(header: string | undefined): { user: string; password: string } | null {
  if (!header || !/^Basic /i.test(header)) return null;
  const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator === -1) return null;
  return { user: decoded.slice(0, separator), password: decoded.slice(separator + 1) };
}

/**
 * POST /internal/mediamtx/auth. `authorization` is the gateway's own Basic credential; `rawBody`
 * is MediaMTX's auth payload. Anything that is not explicitly allowed is denied. The payload
 * carries the viewer token: it is hashed for the lookup and never logged or stored.
 */
export async function authorizeGatewayRequest(
  authorization: string | undefined,
  rawBody: unknown,
): Promise<GatewayAuthDecision> {
  const streaming = getStreaming();
  if (!streaming.enabled || streaming.hookSecret === null) return DENY;

  const caller = basicCredentials(authorization);
  // Evaluate both comparisons so the timing does not tell which half was wrong.
  const userOk = caller !== null && safeEqual(caller.user, HOOK_USERNAME);
  const secretOk = caller !== null && safeEqual(caller.password, streaming.hookSecret);
  if (!userOk || !secretOk) return DENY;

  const parsed = gatewayAuthBodySchema.safeParse(rawBody);
  if (!parsed.success) return DENY;
  const body = parsed.data;

  // Our own Control API calls come back to us through the gateway as action "api".
  if (body.action === 'api') {
    const allowed =
      streaming.controlPassword !== null &&
      safeEqual(body.user ?? '', CONTROL_USERNAME) &&
      safeEqual(body.password ?? '', streaming.controlPassword);
    return allowed ? { allow: true, body: {} } : DENY;
  }

  // Viewers: read over WebRTC only. Publishing, playback, metrics, pprof and every other
  // protocol are refused. `id` is null for the gateway's built-in player page — refused too.
  if (body.action !== 'read' || body.protocol !== 'webrtc') return DENY;
  if (!body.id || !UUID.test(body.id)) return DENY;
  // A plain bearer token only: "user:password" forms (Basic, or a bearer containing ":") are not ours.
  if (!body.token || (body.user ?? '') !== '') return DENY;
  if (!body.path || !body.path.startsWith(CAMERA_PATH_PREFIX)) return DENY;

  const session = await prisma.streamSession.findUnique({
    where: { tokenHash: sha256Hex(body.token) },
    select: {
      id: true,
      userId: true,
      expiresAt: true,
      revokedAt: true,
      camera: { select: { id: true, streamPath: true, status: true, deletedAt: true } },
    },
  });
  if (!session) return DENY;
  const now = new Date();
  if (session.revokedAt !== null || session.expiresAt.getTime() <= now.getTime()) return DENY;
  if (session.camera.deletedAt !== null || session.camera.status === 'DISABLED') return DENY;
  if (session.camera.streamPath !== body.path) return DENY;
  // The viewer must keep the `sid` we issued, so the gateway session stays attributable (kick).
  if (sidOf(body.query ?? '') !== session.id) return DENY;

  // Authorization is never cached: the user must still be active and still allowed to watch.
  const user = await loadUserForAuth(prisma, session.userId);
  if (!user || user.status !== 'ACTIVE' || user.organization.status !== 'ACTIVE') return DENY;
  const { principal } = buildAuthContext(user, 'gateway-auth-hook');
  if (!(await isCameraInScope(prisma, principal, 'cameras:view_live', session.camera.id))) return DENY;

  return { allow: true, body: { expireAt: session.expiresAt.toISOString() } };
}

// ───────────────────────── sweep ─────────────────────────

export type SweepResult = { expired: number; deleted: number; kicked: number };

/**
 * Housekeeping, safe on several instances: mark expired sessions, delete rows past retention,
 * and kick every gateway viewer on a camera path that no live stream session accounts for.
 */
export async function sweepStreamSessions(now: Date = new Date()): Promise<SweepResult> {
  const expired = await prisma.streamSession.updateMany({
    where: { revokedAt: null, expiresAt: { lte: now } },
    data: { revokedAt: now, revokedReason: 'expired' },
  });
  const deleted = await prisma.streamSession.deleteMany({
    where: { expiresAt: { lt: new Date(now.getTime() - STREAM_SESSION_RETENTION_MS) } },
  });

  let kicked = 0;
  const streaming = getStreaming();
  if (streaming.enabled) {
    try {
      const viewers = (await streaming.gateway.listSessions()).filter(
        (viewer) => viewer.state === 'read' && viewer.path.startsWith(CAMERA_PATH_PREFIX),
      );
      const sids = viewers
        .map((viewer) => sidOf(viewer.query))
        .filter((sid): sid is string => sid !== null && UUID.test(sid));
      const live =
        sids.length === 0
          ? []
          : await prisma.streamSession.findMany({
              where: { id: { in: [...new Set(sids)] }, revokedAt: null, expiresAt: { gt: now } },
              select: { id: true, camera: { select: { streamPath: true } } },
            });
      const pathBySession = new Map(live.map((session) => [session.id, session.camera.streamPath]));
      for (const viewer of viewers) {
        const sid = sidOf(viewer.query);
        if (sid !== null && pathBySession.get(sid) === viewer.path) continue;
        if (await streaming.gateway.kickSession(viewer.id)) kicked += 1;
      }
    } catch (error) {
      // Gateway unreachable: nothing to kick right now; the next pass tries again.
      if (!isGatewayError(error)) throw error;
    }
  }
  return { expired: expired.count, deleted: deleted.count, kicked };
}
