import type { Prisma } from '@prisma/client';
import type { RequestHandler, Response } from 'express';
import { canonicalJson, sha256Hex } from '../crypto/hash';
import { isUniqueViolation, prisma } from '../db/prisma';
import {
  IdempotencyInProgressError,
  IdempotencyKeyRequiredError,
  IdempotencyKeyReusedError,
  UnauthenticatedError,
} from '../errors';
import { logger } from '../logger';

/**
 * Idempotent mutations (docs/API-CONTRACT.md §6), backed by the `idempotency_keys` table.
 *
 *   router.post('/check-in', requireAuth, requirePermission('attendance:self'),
 *               validate({ body }), idempotent('attendance.check-in'), controller.checkIn);
 *
 * - Header `Idempotency-Key` (8–128 chars of [A-Za-z0-9_.:-]) is required → else 400 IDEMPOTENCY_KEY_REQUIRED.
 * - The key is unique per (organization, user, operation). The first request claims it with an
 *   INSERT (the unique index arbitrates simultaneous requests) and runs the handler.
 * - Same key + same request (path + body) after completion → the stored status/body is replayed
 *   with `Idempotency-Replayed: true`; the handler does not run again.
 * - Same key + different request → 409 IDEMPOTENCY_KEY_REUSED.
 * - Same key while the first request is still running → 409 IDEMPOTENCY_IN_PROGRESS.
 * - Responses with status >= 500 are NOT stored (the claim is released so the client can retry).
 *
 * Place it after `requireAuth` and after `validate()` so unauthenticated or malformed requests
 * never consume a key.
 */

export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const IDEMPOTENCY_REPLAYED_HEADER = 'Idempotency-Replayed';
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

/** A claim whose request never finished (process crash) may be taken over after this long. */
export const IDEMPOTENCY_STALE_CLAIM_MS = 5 * 60 * 1000;

function requestHashOf(method: string, path: string, body: unknown): string {
  return sha256Hex(canonicalJson({ method, path, body: body ?? null }));
}

export function idempotent(operation: string): RequestHandler {
  return async (req, res, next) => {
    const principal = req.principal;
    if (!principal) throw new UnauthenticatedError();

    const key = req.get(IDEMPOTENCY_HEADER);
    if (typeof key !== 'string' || !KEY_PATTERN.test(key)) throw new IdempotencyKeyRequiredError();

    const path = req.originalUrl.split('?')[0] ?? req.originalUrl;
    const requestHash = requestHashOf(req.method, path, req.body);
    const scope = { organizationId: principal.organizationId, userId: principal.userId, operation, key };

    let claimId: string | null = null;
    for (let attempt = 0; attempt < 2 && claimId === null; attempt += 1) {
      try {
        const claim = await prisma.idempotencyKey.create({
          data: { ...scope, requestHash },
          select: { id: true },
        });
        claimId = claim.id;
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;

        const existing = await prisma.idempotencyKey.findUnique({
          where: { organizationId_userId_operation_key: scope },
        });
        if (!existing) continue; // released in between (5xx) — claim again

        if (existing.requestHash !== requestHash) throw new IdempotencyKeyReusedError();

        if (existing.responseStatus === null) {
          const isStale = Date.now() - existing.createdAt.getTime() > IDEMPOTENCY_STALE_CLAIM_MS;
          if (!isStale) throw new IdempotencyInProgressError();
          // The original request died without an answer: release the claim and take over.
          await prisma.idempotencyKey.deleteMany({ where: { id: existing.id, responseStatus: null } });
          continue;
        }

        res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
        if (existing.responseBody === null) res.status(existing.responseStatus).end();
        else res.status(existing.responseStatus).json(existing.responseBody);
        return;
      }
    }
    if (claimId === null) throw new IdempotencyInProgressError();

    captureResponse(res, claimId);
    next();
  };
}

/**
 * Persists the outcome BEFORE the response leaves the process, so a client that retries the
 * instant it receives the answer always gets the replay (never IDEMPOTENCY_IN_PROGRESS).
 */
function captureResponse(res: Response, claimId: string): void {
  let settled = false;

  const settle = async (body: unknown): Promise<void> => {
    if (settled) return;
    settled = true;
    try {
      if (res.statusCode >= 500) {
        await prisma.idempotencyKey.deleteMany({ where: { id: claimId } });
      } else {
        await prisma.idempotencyKey.update({
          where: { id: claimId },
          data: {
            responseStatus: res.statusCode,
            responseBody: body === undefined || body === null ? undefined : (body as Prisma.InputJsonValue),
          },
        });
      }
    } catch (error) {
      // The business operation already happened; never turn a bookkeeping failure into an error.
      logger.error({ err: error, claimId }, 'failed to persist idempotency result');
    }
  };

  const originalJson = res.json.bind(res);
  const originalEnd = res.end.bind(res) as (...args: unknown[]) => Response;

  res.json = ((body?: unknown) => {
    void settle(body).then(() => originalJson(body));
    return res;
  }) as Response['json'];

  // Responses without a JSON body (204, sendStatus, …).
  res.end = ((...args: unknown[]) => {
    if (settled) return originalEnd(...args);
    const chunk = args[0];
    let body: unknown = null;
    if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) {
      const text = chunk.toString();
      try {
        body = text.length > 0 ? (JSON.parse(text) as unknown) : null;
      } catch {
        body = text;
      }
    }
    void settle(body).then(() => originalEnd(...args));
    return res;
  }) as Response['end'];
}
