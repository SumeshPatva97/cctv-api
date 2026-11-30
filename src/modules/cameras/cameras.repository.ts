import type { CameraHealthSource, CameraHealthStatus, Prisma } from '@prisma/client';
import type { DbClient } from '../../common/db/prisma';
import { HAS_CREDENTIALS_PREFIX } from './camera-secret';

/**
 * Camera queries. Two families, deliberately separate:
 *   - read models for the API (`findMany`, `findFirst`, …): the `secret` relation is NEVER
 *     included, so no list/detail query can carry ciphertext;
 *   - `findForGateway`: the only query that selects `camera_secrets`, used by provisioning and
 *     the connection probe.
 */

const withSite = { site: { select: { id: true, name: true } } } satisfies Prisma.CameraInclude;
export type CameraRecord = Prisma.CameraGetPayload<{ include: typeof withSite }>;

export function findMany(
  db: DbClient,
  args: {
    where: Prisma.CameraWhereInput;
    orderBy: Prisma.CameraOrderByWithRelationInput[];
    skip: number;
    take: number;
  },
): Promise<CameraRecord[]> {
  return db.camera.findMany({ ...args, include: withSite });
}

export function count(db: DbClient, where: Prisma.CameraWhereInput): Promise<number> {
  return db.camera.count({ where });
}

export function findFirst(db: DbClient, where: Prisma.CameraWhereInput): Promise<CameraRecord | null> {
  return db.camera.findFirst({ where, include: withSite });
}

/** Of `ids`, those that also match `where` (used to compute canViewLive / canManage). */
export async function idsMatching(
  db: DbClient,
  where: Prisma.CameraWhereInput,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db.camera.findMany({
    where: { AND: [where, { id: { in: [...ids] } }] },
    select: { id: true },
  });
  return new Set(rows.map((row) => row.id));
}

/**
 * Of `cameraIds`, those with stored credentials — decided by the non-secret marker in front of
 * the ciphertext. Selects only `camera_id`; the ciphertext never leaves the database.
 */
export async function idsWithCredentials(db: DbClient, cameraIds: readonly string[]): Promise<Set<string>> {
  if (cameraIds.length === 0) return new Set();
  const rows = await db.cameraSecret.findMany({
    where: { cameraId: { in: [...cameraIds] }, encryptedConfig: { startsWith: HAS_CREDENTIALS_PREFIX } },
    select: { cameraId: true },
  });
  return new Set(rows.map((row) => row.cameraId));
}

export function create(db: DbClient, data: Prisma.CameraUncheckedCreateInput): Promise<CameraRecord> {
  return db.camera.create({ data, include: withSite });
}

export function update(
  db: DbClient,
  id: string,
  data: Prisma.CameraUncheckedUpdateInput,
): Promise<CameraRecord> {
  return db.camera.update({ where: { id }, data, include: withSite });
}

// ───────────────────────── secrets (gateway side only) ─────────────────────────

const forGateway = {
  id: true,
  organizationId: true,
  siteId: true,
  status: true,
  host: true,
  port: true,
  transport: true,
  streamPath: true,
  lastHealthStatus: true,
  deletedAt: true,
  secret: { select: { encryptedConfig: true, keyVersion: true } },
} satisfies Prisma.CameraSelect;
export type CameraForGateway = Prisma.CameraGetPayload<{ select: typeof forGateway }>;

/** The camera WITH its encrypted secret. Only for building the gateway source URL. */
export function findForGateway(db: DbClient, cameraId: string): Promise<CameraForGateway | null> {
  return db.camera.findFirst({ where: { id: cameraId, deletedAt: null }, select: forGateway });
}

export function findSecret(
  db: DbClient,
  cameraId: string,
): Promise<{ encryptedConfig: string; keyVersion: number } | null> {
  return db.cameraSecret.findUnique({
    where: { cameraId },
    select: { encryptedConfig: true, keyVersion: true },
  });
}

export async function upsertSecret(
  db: DbClient,
  cameraId: string,
  sealed: { encryptedConfig: string; keyVersion: number },
): Promise<void> {
  await db.cameraSecret.upsert({
    where: { cameraId },
    create: { cameraId, ...sealed },
    update: sealed,
  });
}

export async function deleteSecret(db: DbClient, cameraId: string): Promise<void> {
  await db.cameraSecret.deleteMany({ where: { cameraId } });
}

// ───────────────────────── assignments ─────────────────────────

export function listAssignments(db: DbClient, cameraId: string) {
  return db.cameraAssignment.findMany({
    where: { cameraId },
    select: { userId: true, user: { select: { fullName: true, email: true } } },
    orderBy: [{ user: { fullName: 'asc' } }, { userId: 'asc' }],
  });
}

export async function assignedUserIds(db: DbClient, cameraId: string): Promise<string[]> {
  const rows = await db.cameraAssignment.findMany({ where: { cameraId }, select: { userId: true } });
  return rows.map((row) => row.userId);
}

// ───────────────────────── health ─────────────────────────

export function recentHealthEvents(db: DbClient, cameraId: string, take: number) {
  return db.cameraHealthEvent.findMany({
    where: { cameraId },
    orderBy: [{ checkedAt: 'desc' }, { id: 'desc' }],
    take,
  });
}

export function latestHealthEvent(db: DbClient, cameraId: string) {
  return db.cameraHealthEvent.findFirst({
    where: { cameraId },
    orderBy: [{ checkedAt: 'desc' }, { id: 'desc' }],
  });
}

export function createHealthEvent(
  db: DbClient,
  data: {
    organizationId: string;
    cameraId: string;
    status: CameraHealthStatus;
    source: CameraHealthSource;
    checkedAt: Date;
    details: Prisma.InputJsonValue;
  },
) {
  return db.cameraHealthEvent.create({ data });
}
