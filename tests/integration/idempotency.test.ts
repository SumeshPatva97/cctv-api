import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import type supertest from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { requireAuth } from '../../src/common/auth/middleware';
import { ConflictError } from '../../src/common/errors';
import { IDEMPOTENCY_STALE_CLAIM_MS, idempotent } from '../../src/common/middleware/idempotency';
import { validate, z } from '../../src/common/validation';
import { modules } from '../../src/modules';
import { loginAs, type ApiClient, type ErrorBody } from '../helpers/api';
import { prisma } from '../helpers/db';
import { createOrganization, createUserWithRole } from '../helpers/factories';

/**
 * `idempotent(operation)` exercised through a throwaway module mounted next to the real ones.
 * The handler counts its executions, so "ran exactly once" is observable.
 */
let executions = 0;
let failNext: 'none' | 'server-error' | 'conflict' = 'none';
let handlerDelayMs = 0;
/** When set, the handler does not answer before the test opens the gate (no timing assumptions). */
let handlerGate: Promise<void> | null = null;

const testRouter = Router();
testRouter.post(
  '/orders',
  requireAuth,
  validate({ body: z.object({ item: z.string(), quantity: z.number().int().optional() }).strict() }),
  idempotent('test.create-order'),
  async (req, res) => {
    executions += 1;
    const execution = executions;
    if (handlerDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, handlerDelayMs));
    if (handlerGate) await handlerGate;
    if (failNext === 'server-error') {
      failNext = 'none';
      throw new Error('database exploded');
    }
    if (failNext === 'conflict') {
      failNext = 'none';
      throw new ConflictError('Out of stock');
    }
    res
      .status(201)
      .json({ data: { orderId: randomUUID(), execution, item: (req.body as { item: string }).item } });
  },
);
testRouter.post('/orders/:orderId/cancel', requireAuth, idempotent('test.cancel-order'), (_req, res) => {
  executions += 1;
  res.status(204).end();
});
testRouter.post('/other', requireAuth, idempotent('test.other-operation'), (_req, res) => {
  executions += 1;
  res.status(200).json({ data: { execution: executions } });
});

const testApp = createApp({
  modules: [...modules, { name: 'idempotency-test', basePath: '/test', router: testRouter }],
});
const ORDERS = '/api/v1/test/orders';

const errorCode = (response: { body: unknown }) => (response.body as ErrorBody).error.code;
const key = () => randomUUID();

async function client(): Promise<{ client: ApiClient; userId: string; organizationId: string }> {
  const org = await createOrganization();
  const user = await createUserWithRole(org, 'EMPLOYEE');
  return { client: await loginAs(user, testApp), userId: user.id, organizationId: org.organization.id };
}

/**
 * Sends the requests at once and keeps the handler of the winner from answering until every
 * other request has been answered — however slow the machine is, the losers always meet a
 * claim that is still in flight.
 */
async function raceWhileHandlerIsHeld(requests: supertest.Test[]): Promise<supertest.Response[]> {
  let open: () => void = () => undefined;
  handlerGate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let answered = 0;
  const pending = requests.map((request) =>
    request.then((response) => {
      answered += 1;
      if (answered === requests.length - 1) open();
      return response;
    }),
  );
  try {
    return await Promise.all(pending);
  } finally {
    open();
    handlerGate = null;
  }
}

beforeEach(() => {
  executions = 0;
  failNext = 'none';
  handlerGate = null;
  handlerDelayMs = 0;
});

describe('idempotent() middleware', () => {
  it('requires a well-formed Idempotency-Key header (400 IDEMPOTENCY_KEY_REQUIRED)', async () => {
    const { client: api } = await client();
    const missing = await api.post(ORDERS, { item: 'tea' }).expect(400);
    expect(errorCode(missing)).toBe('IDEMPOTENCY_KEY_REQUIRED');

    for (const bad of ['short', 'x'.repeat(129), 'has spaces in it', 'semi;colon;key', 'quote"key"123']) {
      const response = await api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', bad);
      expect(response.status, bad).toBe(400);
      expect(errorCode(response)).toBe('IDEMPOTENCY_KEY_REQUIRED');
    }
    expect(executions).toBe(0);
    expect(await prisma.idempotencyKey.count()).toBe(0);
  });

  it('replays the stored response for the same key and body, without running the handler again', async () => {
    const { client: api, userId, organizationId } = await client();
    const idempotencyKey = key();

    const first = await api
      .post(ORDERS, { item: 'tea', quantity: 2 })
      .set('Idempotency-Key', idempotencyKey)
      .expect(201);
    expect(first.headers['idempotency-replayed']).toBeUndefined();

    // Same payload with a different key order is the same request.
    const replay = await api
      .post(ORDERS, { quantity: 2, item: 'tea' })
      .set('Idempotency-Key', idempotencyKey)
      .expect(201);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect(replay.headers['x-request-id']).not.toBe(first.headers['x-request-id']);

    const third = await api
      .post(ORDERS, { item: 'tea', quantity: 2 })
      .set('Idempotency-Key', idempotencyKey)
      .expect(201);
    expect(third.body).toEqual(first.body);
    expect(executions).toBe(1);

    const row = await prisma.idempotencyKey.findFirstOrThrow();
    expect(row).toMatchObject({
      organizationId,
      userId,
      operation: 'test.create-order',
      key: idempotencyKey,
      responseStatus: 201,
    });
    expect(row.responseBody).toEqual(first.body);
    expect(row.requestHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects the same key with a different body (409 IDEMPOTENCY_KEY_REUSED)', async () => {
    const { client: api } = await client();
    const idempotencyKey = key();
    await api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey).expect(201);

    const reused = await api
      .post(ORDERS, { item: 'coffee' })
      .set('Idempotency-Key', idempotencyKey)
      .expect(409);
    expect(errorCode(reused)).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(reused.headers['idempotency-replayed']).toBeUndefined();
    expect(executions).toBe(1);
  });

  it('two simultaneous requests with the same key run the handler exactly once', async () => {
    const { client: api } = await client();
    const idempotencyKey = key();

    const [a, b] = await raceWhileHandlerIsHeld(
      [0, 1].map(() => api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey)),
    );

    const statuses = [a!.status, b!.status].sort();
    expect(statuses).toEqual([201, 409]);
    const loser = a!.status === 409 ? a! : b!;
    const winner = a!.status === 201 ? a! : b!;
    expect(errorCode(loser)).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect(executions).toBe(1);
    expect(await prisma.idempotencyKey.count()).toBe(1);

    // Once the first request has finished, a retry gets the original answer.
    const retry = await api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey).expect(201);
    expect(retry.headers['idempotency-replayed']).toBe('true');
    expect(retry.body).toEqual(winner.body);
    expect(executions).toBe(1);
  });

  it('five simultaneous requests still execute once', async () => {
    const { client: api } = await client();
    const idempotencyKey = key();
    const responses = await raceWhileHandlerIsHeld(
      Array.from({ length: 5 }, () =>
        api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey),
      ),
    );
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(4);
    expect(executions).toBe(1);
  });

  it('does not store 5xx results: the key can be retried and then runs again', async () => {
    const { client: api } = await client();
    const idempotencyKey = key();

    failNext = 'server-error';
    const failed = await api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey).expect(500);
    expect(errorCode(failed)).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(failed.body)).not.toContain('database exploded');
    expect(await prisma.idempotencyKey.count()).toBe(0);

    const retry = await api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey).expect(201);
    expect(retry.headers['idempotency-replayed']).toBeUndefined();
    expect(executions).toBe(2);
  });

  it('stores and replays business errors (4xx) so a retry cannot double-apply', async () => {
    const { client: api } = await client();
    const idempotencyKey = key();

    failNext = 'conflict';
    const first = await api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey).expect(409);
    expect(errorCode(first)).toBe('CONFLICT');

    const replay = await api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey).expect(409);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.body).toEqual(first.body);
    expect(executions).toBe(1);
  });

  it('replays bodiless responses (204)', async () => {
    const { client: api } = await client();
    const idempotencyKey = key();
    const path = `/api/v1/test/orders/${randomUUID()}/cancel`;

    await api.post(path).set('Idempotency-Key', idempotencyKey).expect(204);
    const replay = await api.post(path).set('Idempotency-Key', idempotencyKey).expect(204);
    expect(replay.headers['idempotency-replayed']).toBe('true');
    expect(replay.text).toBe('');
    expect(executions).toBe(1);

    // Same key and operation but another resource in the path is a different request.
    const otherPath = `/api/v1/test/orders/${randomUUID()}/cancel`;
    expect(errorCode(await api.post(otherPath).set('Idempotency-Key', idempotencyKey).expect(409))).toBe(
      'IDEMPOTENCY_KEY_REUSED',
    );
  });

  it('scopes keys per user and per operation', async () => {
    const { client: alice } = await client();
    const { client: bob } = await client();
    const idempotencyKey = key();

    const a = await alice.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey).expect(201);
    const b = await bob.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey).expect(201);
    expect(b.headers['idempotency-replayed']).toBeUndefined();
    expect(b.body).not.toEqual(a.body);

    const otherOperation = await alice
      .post('/api/v1/test/other')
      .set('Idempotency-Key', idempotencyKey)
      .expect(200);
    expect(otherOperation.headers['idempotency-replayed']).toBeUndefined();
    expect(executions).toBe(3);
    expect(await prisma.idempotencyKey.count()).toBe(3);
  });

  it('does not consume a key for unauthenticated or invalid requests', async () => {
    const { client: api } = await client();
    const idempotencyKey = key();

    await api.post(ORDERS, { item: 42 }).set('Idempotency-Key', idempotencyKey).expect(400);
    expect(await prisma.idempotencyKey.count()).toBe(0);

    // The same key is still free for the corrected request.
    await api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey).expect(201);
    expect(executions).toBe(1);
  });

  it('takes over a claim whose request died long ago instead of blocking forever', async () => {
    const { client: api } = await client();
    const idempotencyKey = key();
    handlerDelayMs = 150;
    const inFlight = api
      .post(ORDERS, { item: 'tea' })
      .set('Idempotency-Key', idempotencyKey)
      .then((r) => r);
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Fresh claim → IN_PROGRESS.
    expect(
      errorCode(await api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', idempotencyKey).expect(409)),
    ).toBe('IDEMPOTENCY_IN_PROGRESS');
    await inFlight;

    // Simulate a crashed first request: an unanswered claim older than the stale threshold.
    const crashedKey = key();
    const reference = await prisma.idempotencyKey.findFirstOrThrow();
    await prisma.idempotencyKey.create({
      data: {
        organizationId: reference.organizationId,
        userId: reference.userId,
        operation: 'test.create-order',
        key: crashedKey,
        requestHash: reference.requestHash,
        createdAt: new Date(Date.now() - IDEMPOTENCY_STALE_CLAIM_MS - 1000),
      },
    });
    handlerDelayMs = 0;
    const recovered = await api.post(ORDERS, { item: 'tea' }).set('Idempotency-Key', crashedKey).expect(201);
    expect(recovered.headers['idempotency-replayed']).toBeUndefined();
    expect(executions).toBe(2);
  });
});
