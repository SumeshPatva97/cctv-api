import type { AuditLog, Prisma } from '@prisma/client';
import { requestContext } from '../context/request-context';
import { prisma, type DbClient } from '../db/prisma';

/**
 * Business audit trail (append-only table `audit_logs`).
 *
 *   // inside a transaction — actor, request id and IP come from the request context:
 *   await prisma.$transaction(async (tx) => {
 *     const site = await tx.site.create({ ... });
 *     await audit.record(tx, { action: 'site.created', entityType: 'site', entityId: site.id,
 *                              metadata: { after: { name: site.name } } });
 *   });
 *
 *   // outside a request (jobs) or before authentication (login) — pass the context explicitly:
 *   await audit.record({ organizationId, actorUserId: user.id }, { action: 'auth.login_failed', ... });
 */

export type AuditEntry = {
  /** "<entity>.<verb>", e.g. "user.created", "auth.login_succeeded". */
  action: string;
  entityType: string;
  entityId?: string | null;
  /** `{ before?, after?, reason?, … }`. Sensitive keys are stripped automatically. */
  metadata?: Record<string, unknown> | null;
};

/** Explicit audit context; every omitted field falls back to the current request context. */
export type AuditContext = {
  /** Transaction (or client) to write with. Defaults to the root client. */
  tx?: DbClient;
  organizationId?: string;
  actorUserId?: string | null;
  requestId?: string | null;
  ipAddress?: string | null;
};

const SENSITIVE_KEY =
  /password|passphrase|secret|token|hash|credential|authorization|cookie|private[-_]?key/i;
const MAX_DEPTH = 8;
const MAX_STRING_LENGTH = 2000;

/**
 * Deep-copies metadata for storage: drops every key that looks sensitive (password, secret,
 * token, hash, credential, …), serializes dates, truncates huge strings and bounds depth.
 */
export function sanitizeAuditMetadata(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') {
    return value.length > MAX_STRING_LENGTH ? `${value.slice(0, MAX_STRING_LENGTH)}…` : value;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'object') return null; // functions, symbols
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map((item) => sanitizeAuditMetadata(item, depth + 1));
  if (Buffer.isBuffer(value)) return '[binary]';

  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(key)) continue;
    if (child === undefined) continue;
    result[key] = sanitizeAuditMetadata(child, depth + 1);
  }
  return result;
}

function isDbClient(target: DbClient | AuditContext): target is DbClient {
  return typeof (target as { auditLog?: unknown }).auditLog === 'object';
}

async function record(target: DbClient | AuditContext, entry: AuditEntry): Promise<AuditLog> {
  const explicit: AuditContext = isDbClient(target) ? { tx: target } : target;
  const ambient = requestContext.get();

  const organizationId = explicit.organizationId ?? ambient?.principal?.organizationId;
  if (!organizationId) {
    throw new Error(
      `audit.record("${entry.action}") needs an organizationId (no authenticated request context)`,
    );
  }
  const actorUserId =
    explicit.actorUserId !== undefined ? explicit.actorUserId : (ambient?.principal?.userId ?? null);
  const requestId = explicit.requestId !== undefined ? explicit.requestId : (ambient?.requestId ?? null);
  const ipAddress = explicit.ipAddress !== undefined ? explicit.ipAddress : (ambient?.ipAddress ?? null);

  const metadata =
    entry.metadata === undefined || entry.metadata === null
      ? undefined
      : (sanitizeAuditMetadata(entry.metadata) as Prisma.InputJsonValue);

  return (explicit.tx ?? prisma).auditLog.create({
    data: {
      organizationId,
      actorUserId,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      metadata,
      requestId,
      ipAddress,
    },
  });
}

export const audit = { record, sanitize: sanitizeAuditMetadata };
