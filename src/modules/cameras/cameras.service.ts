import { randomBytes, randomUUID } from 'node:crypto';
import type { CameraStatus, Prisma } from '@prisma/client';
import { audit } from '../../common/audit/audit';
import { siteAccessFor, type Principal } from '../../common/auth/principal';
import { cameraScopeWhere } from '../../common/auth/scope';
import { prisma, type DbClient } from '../../common/db/prisma';
import { ForbiddenError, NotFoundError, UnprocessableError } from '../../common/errors';
import { paginated, toSkipTake, type PaginatedResponse } from '../../common/validation';
import { CAMERA_PATH_PREFIX } from '../../integrations/streaming/connection-probe';
import { getStreaming } from '../../integrations/streaming/runtime';
import {
  announceRevocations,
  revokeStreamSessions,
  type RevokedStreamSession,
  type StreamRevocationReason,
} from '../streaming/stream-sessions.service';
import { emitCameraStatusChanged } from './camera-events';
import { CONNECTION_MESSAGES, checkCameraHealth } from './camera-health';
import { scheduleDeprovision, scheduleProvision } from './camera-provisioning';
import { hasCredentials, openCameraSecret, sealCameraSecret, type CameraSecretConfig } from './camera-secret';
import * as repository from './cameras.repository';
import type { CameraRecord } from './cameras.repository';
import type {
  CameraAssignmentDto,
  CameraDto,
  CameraHealthDto,
  ConnectionTestResultDto,
  CreateCameraBody,
  ListCamerasQuery,
  ReplaceAssignmentsBody,
  UpdateCameraBody,
} from './cameras.schema';

/**
 * Camera registry (contract §8). Rules that hold for every function here:
 *   - Access is the camera scope of the permission in question; outside it → 404.
 *   - The secret (RTSP path, username, password) is written through `camera-secret.ts` and is
 *     never part of a response, an audit row, a log line or a realtime payload. Host and port
 *     are shown only to callers who can manage the camera and are kept out of audit metadata
 *     (the audit log is readable without `cameras:manage`).
 *   - Gateway work happens after the transaction, in the background: a gateway problem never
 *     fails the request, the status tells.
 */

const notFound = () => new NotFoundError('Camera not found');

type Flags = { canViewLive: boolean; canManage: boolean; hasCredentials: boolean };

function toCameraDto(camera: CameraRecord, flags: Flags): CameraDto {
  return {
    id: camera.id,
    name: camera.name,
    description: camera.description,
    location: camera.location,
    siteId: camera.siteId,
    site: { id: camera.site.id, name: camera.site.name },
    type: camera.type,
    provider: camera.provider,
    status: camera.status,
    lastHealthStatus: camera.lastHealthStatus,
    lastHealthCheckAt: camera.lastHealthCheckAt?.toISOString() ?? null,
    lastOnlineAt: camera.lastOnlineAt?.toISOString() ?? null,
    canViewLive: flags.canViewLive,
    canManage: flags.canManage,
    ...(flags.canManage
      ? {
          connection: {
            host: camera.host,
            port: camera.port,
            transport: camera.transport,
            hasCredentials: flags.hasCredentials,
          },
        }
      : {}),
    createdAt: camera.createdAt.toISOString(),
    updatedAt: camera.updatedAt.toISOString(),
  };
}

/** Adds the per-caller flags (and, for managers, the connection block) to camera rows. */
async function present(
  principal: Principal,
  cameras: CameraRecord[],
  db: DbClient = prisma,
): Promise<CameraDto[]> {
  const ids = cameras.map((camera) => camera.id);
  const liveScope = cameraScopeWhere(principal, 'cameras:view_live');
  const manageScope = cameraScopeWhere(principal, 'cameras:manage');
  const [viewable, manageable] = await Promise.all([
    liveScope ? repository.idsMatching(db, liveScope, ids) : new Set<string>(),
    manageScope ? repository.idsMatching(db, manageScope, ids) : new Set<string>(),
  ]);
  const withCredentials = await repository.idsWithCredentials(db, [...manageable]);
  return cameras.map((camera) =>
    toCameraDto(camera, {
      // A disabled camera cannot be streamed by anyone.
      canViewLive: viewable.has(camera.id) && camera.status !== 'DISABLED',
      canManage: manageable.has(camera.id),
      hasCredentials: withCredentials.has(camera.id),
    }),
  );
}

async function presentOne(
  principal: Principal,
  camera: CameraRecord,
  db: DbClient = prisma,
): Promise<CameraDto> {
  const [dto] = await present(principal, [camera], db);
  if (!dto) throw notFound();
  return dto;
}

async function findInScope(
  db: DbClient,
  principal: Principal,
  permission: 'cameras:read' | 'cameras:manage',
  cameraId: string,
): Promise<CameraRecord> {
  const scope = cameraScopeWhere(principal, permission);
  if (!scope) throw new ForbiddenError();
  const camera = await repository.findFirst(db, { AND: [scope, { id: cameraId }] });
  if (!camera) throw notFound();
  return camera;
}

/** What an audit row may say about a camera: no host, port, path or credentials. */
const auditView = (camera: CameraRecord) => ({
  name: camera.name,
  siteId: camera.siteId,
  description: camera.description,
  location: camera.location,
  type: camera.type,
  transport: camera.transport,
  status: camera.status,
});

/** 422 with `details[].code = TARGET_NOT_ALLOWED` unless the SSRF policy accepts the host. */
async function assertTargetAllowed(host: string): Promise<void> {
  const decision = await getStreaming().targetPolicy.check(host);
  if (decision.allowed) return;
  throw new UnprocessableError('The camera address is not allowed', [
    {
      path: 'host',
      code: 'TARGET_NOT_ALLOWED',
      message:
        decision.reason === 'invalid_host'
          ? 'Not a valid hostname or IP address'
          : decision.reason === 'unresolvable'
            ? 'The hostname could not be resolved'
            : CONNECTION_MESSAGES.TARGET_NOT_ALLOWED,
    },
  ]);
}

/** The site must exist in the caller's organization (422) and be manageable by the caller (403). */
async function assertSiteManageable(db: DbClient, principal: Principal, siteId: string): Promise<void> {
  const site = await db.site.findFirst({
    where: { id: siteId, organizationId: principal.organizationId },
    select: { id: true, status: true },
  });
  if (!site) throw new UnprocessableError('Unknown site', [{ path: 'siteId', message: 'Site not found' }]);
  if (site.status !== 'ACTIVE') {
    throw new UnprocessableError('The site is archived', [{ path: 'siteId', message: 'Site is archived' }]);
  }
  const access = siteAccessFor(principal, 'cameras:manage');
  if (access !== 'ALL' && !access.includes(siteId)) throw new ForbiddenError();
}

// ───────────────────────── read ─────────────────────────

export async function listCameras(
  principal: Principal,
  query: ListCamerasQuery,
): Promise<PaginatedResponse<CameraDto>> {
  const scope = cameraScopeWhere(principal, 'cameras:read');
  if (!scope) throw new ForbiddenError();
  const where: Prisma.CameraWhereInput = {
    AND: [
      scope,
      query.status ? { status: query.status } : {},
      query.siteId ? { siteId: query.siteId } : {},
      query.q
        ? {
            OR: [
              { name: { contains: query.q, mode: 'insensitive' } },
              { location: { contains: query.q, mode: 'insensitive' } },
              { description: { contains: query.q, mode: 'insensitive' } },
            ],
          }
        : {},
    ],
  };
  const [cameras, total] = await Promise.all([
    repository.findMany(prisma, {
      where,
      orderBy: [{ [query.sort.field]: query.sort.direction }, { name: 'asc' }, { id: 'asc' }],
      ...toSkipTake(query),
    }),
    repository.count(prisma, where),
  ]);
  return paginated(await present(principal, cameras), { page: query.page, pageSize: query.pageSize, total });
}

export async function getCamera(principal: Principal, cameraId: string): Promise<CameraDto> {
  return presentOne(principal, await findInScope(prisma, principal, 'cameras:read', cameraId));
}

export async function getCameraHealth(principal: Principal, cameraId: string): Promise<CameraHealthDto> {
  const camera = await findInScope(prisma, principal, 'cameras:read', cameraId);
  const events = await repository.recentHealthEvents(prisma, camera.id, 20);
  return {
    cameraId: camera.id,
    status: camera.status,
    lastHealthStatus: camera.lastHealthStatus,
    lastHealthCheckAt: camera.lastHealthCheckAt?.toISOString() ?? null,
    lastOnlineAt: camera.lastOnlineAt?.toISOString() ?? null,
    recent: events.map((event) => {
      const details = event.details as { code?: unknown; message?: unknown; latencyMs?: unknown } | null;
      return {
        id: event.id,
        status: event.status,
        source: event.source,
        checkedAt: event.checkedAt.toISOString(),
        details:
          details && typeof details.code === 'string' && typeof details.message === 'string'
            ? {
                code: details.code,
                message: details.message,
                ...(typeof details.latencyMs === 'number' ? { latencyMs: details.latencyMs } : {}),
              }
            : null,
      };
    }),
  };
}

// ───────────────────────── write ─────────────────────────

export async function createCamera(principal: Principal, body: CreateCameraBody): Promise<CameraDto> {
  await assertSiteManageable(prisma, principal, body.siteId);
  await assertTargetAllowed(body.host);

  const id = randomUUID();
  const secret: CameraSecretConfig = {
    path: body.rtspPath,
    username: body.username ?? null,
    password: body.password ?? null,
  };

  const camera = await prisma.$transaction(async (tx) => {
    const created = await repository.create(tx, {
      id,
      organizationId: principal.organizationId,
      siteId: body.siteId,
      name: body.name,
      description: body.description ?? null,
      location: body.location ?? null,
      type: body.type ?? 'IP_CAMERA',
      status: 'PENDING',
      host: body.host,
      port: body.port ?? 554,
      transport: body.transport ?? 'TCP',
      // Opaque and random: the gateway reveals whether a path NAME exists (STREAMING.md §12.4).
      streamPath: `${CAMERA_PATH_PREFIX}${randomBytes(16).toString('hex')}`,
      createdById: principal.userId,
    });
    await repository.upsertSecret(tx, id, sealCameraSecret(id, secret));
    await audit.record(tx, {
      action: 'camera.created',
      entityType: 'camera',
      entityId: id,
      metadata: { after: { ...auditView(created), loginStored: hasCredentials(secret) } },
    });
    return created;
  });

  await emitCameraStatusChanged(camera, camera.status);
  scheduleProvision(camera.id);
  return presentOne(principal, camera);
}

export async function updateCamera(
  principal: Principal,
  cameraId: string,
  body: UpdateCameraBody,
): Promise<CameraDto> {
  // Validate outside the transaction: the SSRF check may do a DNS lookup.
  const existing = await findInScope(prisma, principal, 'cameras:manage', cameraId);
  if (body.siteId !== undefined && body.siteId !== existing.siteId) {
    await assertSiteManageable(prisma, principal, body.siteId);
  }
  if (body.host !== undefined) await assertTargetAllowed(body.host);

  const secretTouched =
    body.rtspPath !== undefined || body.username !== undefined || body.password !== undefined;

  const result = await prisma.$transaction(async (tx) => {
    const before = await findInScope(tx, principal, 'cameras:manage', cameraId);

    let connectionChanged =
      (body.host !== undefined && body.host !== before.host) ||
      (body.port !== undefined && body.port !== before.port) ||
      (body.transport !== undefined && body.transport !== before.transport);

    const hostChanged = body.host !== undefined && body.host !== before.host;
    let loginStored: boolean | undefined;
    let current: CameraSecretConfig | null = null;
    if (secretTouched || hostChanged) {
      const stored = await repository.findSecret(tx, before.id);
      try {
        current = stored ? openCameraSecret(before.id, stored) : null;
      } catch {
        current = null; // unreadable (e.g. key retired): must be replaced completely
      }
    }
    // Stored credentials belong to the device they were entered for. Whoever points the camera
    // at another host must supply the login again (or null for none); otherwise changing `host`
    // would make the gateway present the stored username and password to an address chosen by
    // someone who was never able to read them.
    if (hostChanged && current && hasCredentials(current)) {
      const missing = (['username', 'password'] as const).filter((field) => body[field] === undefined);
      if (missing.length > 0) {
        throw new UnprocessableError(
          'Enter the camera login again when changing the host',
          missing.map((field) => ({
            path: field,
            message: 'Required when the host changes: the stored login is not sent to another address',
          })),
        );
      }
    }
    if (secretTouched) {
      const path = body.rtspPath ?? current?.path;
      if (path === undefined) {
        throw new UnprocessableError('The camera has no stored stream path', [
          { path: 'rtspPath', message: 'Required because no path is stored for this camera' },
        ]);
      }
      const next: CameraSecretConfig = {
        path,
        username: body.username !== undefined ? body.username : (current?.username ?? null),
        password: body.password !== undefined ? body.password : (current?.password ?? null),
      };
      if (
        !current ||
        next.path !== current.path ||
        (next.username || null) !== current.username ||
        (next.password || null) !== current.password
      ) {
        await repository.upsertSecret(tx, before.id, sealCameraSecret(before.id, next));
        connectionChanged = true;
      }
      loginStored = hasCredentials(next);
    }

    const siteChanged = body.siteId !== undefined && body.siteId !== before.siteId;
    let status: CameraStatus = before.status;
    if (body.status === 'DISABLED') status = 'DISABLED';
    else if (body.status === 'PENDING' && before.status === 'DISABLED') status = 'PENDING';
    else if (connectionChanged && before.status !== 'DISABLED') status = 'PENDING';

    const after = await repository.update(tx, before.id, {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.siteId !== undefined ? { siteId: body.siteId } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.location !== undefined ? { location: body.location } : {}),
      ...(body.type !== undefined ? { type: body.type } : {}),
      ...(body.host !== undefined ? { host: body.host } : {}),
      ...(body.port !== undefined ? { port: body.port } : {}),
      ...(body.transport !== undefined ? { transport: body.transport } : {}),
      status,
    });

    const disabled = status === 'DISABLED' && before.status !== 'DISABLED';
    const enabled = before.status === 'DISABLED' && status !== 'DISABLED';
    // Disabling ends every viewer; moving the camera to another site changes who may watch.
    const reason: StreamRevocationReason | null = disabled
      ? 'camera_disabled'
      : siteChanged
        ? 'camera_moved'
        : null;
    const revoked = reason ? await revokeStreamSessions(tx, { cameraId: before.id }, reason) : [];

    await audit.record(tx, {
      action: disabled ? 'camera.disabled' : enabled ? 'camera.enabled' : 'camera.updated',
      entityType: 'camera',
      entityId: before.id,
      metadata: {
        before: auditView(before),
        after: auditView(after),
        connectionChanged,
        ...(loginStored !== undefined ? { loginStored } : {}),
        ...(revoked.length > 0 ? { revokedStreamSessions: revoked.length } : {}),
      },
    });
    return { before, after, connectionChanged, disabled, enabled, revoked, reason };
  });

  const { before, after } = result;
  if (after.status !== before.status) await emitCameraStatusChanged(after, after.status);
  if (result.disabled) {
    // Removing the path drops every viewer at once; no per-session kick needed.
    scheduleDeprovision(after.streamPath);
    if (result.reason) announceRevocations(result.revoked, result.reason, { kick: false });
  } else {
    if (result.reason) announceRevocations(result.revoked, result.reason);
    // (Re)push the path when the source changed, the camera was re-enabled, or the caller
    // explicitly asked for it with `status: "PENDING"`.
    if (
      after.status !== 'DISABLED' &&
      (result.connectionChanged || result.enabled || body.status === 'PENDING')
    ) {
      scheduleProvision(after.id);
    }
  }
  return presentOne(principal, after);
}

export async function deleteCamera(principal: Principal, cameraId: string): Promise<void> {
  const { camera, revoked } = await prisma.$transaction(async (tx) => {
    const before = await findInScope(tx, principal, 'cameras:manage', cameraId);
    await repository.update(tx, before.id, { deletedAt: new Date(), status: 'DISABLED' });
    // The registry row stays for audit history; the credentials have no reason to.
    await repository.deleteSecret(tx, before.id);
    const sessions: RevokedStreamSession[] = await revokeStreamSessions(
      tx,
      { cameraId: before.id },
      'camera_deleted',
    );
    await audit.record(tx, {
      action: 'camera.deleted',
      entityType: 'camera',
      entityId: before.id,
      metadata: {
        before: auditView(before),
        ...(sessions.length > 0 ? { revokedStreamSessions: sessions.length } : {}),
      },
    });
    return { camera: before, revoked: sessions };
  });

  await emitCameraStatusChanged(camera, 'DISABLED');
  scheduleDeprovision(camera.streamPath);
  announceRevocations(revoked, 'camera_deleted', { kick: false });
}

// ───────────────────────── assignments ─────────────────────────

const toAssignmentDto = (row: {
  userId: string;
  user: { fullName: string; email: string };
}): CameraAssignmentDto => ({ userId: row.userId, fullName: row.user.fullName, email: row.user.email });

export async function listAssignments(
  principal: Principal,
  cameraId: string,
): Promise<CameraAssignmentDto[]> {
  const camera = await findInScope(prisma, principal, 'cameras:manage', cameraId);
  return (await repository.listAssignments(prisma, camera.id)).map(toAssignmentDto);
}

export async function replaceAssignments(
  principal: Principal,
  cameraId: string,
  body: ReplaceAssignmentsBody,
): Promise<CameraAssignmentDto[]> {
  const { assignments, revoked } = await prisma.$transaction(async (tx) => {
    const camera = await findInScope(tx, principal, 'cameras:manage', cameraId);

    const users = await tx.user.findMany({
      where: { id: { in: body.userIds }, organizationId: principal.organizationId },
      select: { id: true },
    });
    const known = new Set(users.map((user) => user.id));
    const unknown = body.userIds
      .map((userId, index) => ({ userId, index }))
      .filter(({ userId }) => !known.has(userId));
    if (unknown.length > 0) {
      throw new UnprocessableError(
        'Unknown user',
        unknown.map(({ index }) => ({ path: `userIds.${index}`, message: 'User not found' })),
      );
    }

    const current = await repository.assignedUserIds(tx, camera.id);
    const wanted = new Set(body.userIds);
    const removed = current.filter((userId) => !wanted.has(userId));
    const added = body.userIds.filter((userId) => !current.includes(userId));

    if (removed.length > 0) {
      await tx.cameraAssignment.deleteMany({ where: { cameraId: camera.id, userId: { in: removed } } });
    }
    if (added.length > 0) {
      await tx.cameraAssignment.createMany({
        data: added.map((userId) => ({
          organizationId: principal.organizationId,
          cameraId: camera.id,
          userId,
        })),
      });
    }
    const sessions =
      removed.length > 0
        ? await revokeStreamSessions(
            tx,
            { cameraId: camera.id, userId: { in: removed } },
            'assignment_removed',
          )
        : [];
    if (removed.length > 0 || added.length > 0) {
      await audit.record(tx, {
        action: 'camera.assignments_changed',
        entityType: 'camera',
        entityId: camera.id,
        metadata: {
          before: { userIds: [...current].sort() },
          after: { userIds: [...wanted].sort() },
          ...(sessions.length > 0 ? { revokedStreamSessions: sessions.length } : {}),
        },
      });
    }
    return { assignments: await repository.listAssignments(tx, camera.id), revoked: sessions };
  });

  announceRevocations(revoked, 'assignment_removed');
  return assignments.map(toAssignmentDto);
}

// ───────────────────────── connection test ─────────────────────────

export async function testConnection(
  principal: Principal,
  cameraId: string,
): Promise<ConnectionTestResultDto> {
  const camera = await findInScope(prisma, principal, 'cameras:manage', cameraId);
  const check = await checkCameraHealth(camera.id, 'MANUAL_TEST');
  if (!check) throw notFound();

  await audit.record(prisma, {
    action: 'camera.connection_tested',
    entityType: 'camera',
    entityId: camera.id,
    metadata: { code: check.code, status: check.status },
  });
  return {
    ok: check.code === 'OK',
    status: check.status,
    code: check.code,
    message: check.message,
    latencyMs: check.latencyMs,
    checkedAt: check.checkedAt.toISOString(),
  };
}
