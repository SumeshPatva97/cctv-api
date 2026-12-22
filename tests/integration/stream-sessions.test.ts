import type { Camera, Site, User } from '@prisma/client';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../../src/common/crypto';
import { logger } from '../../src/common/logger';
import { overrideStreaming } from '../../src/integrations/streaming/runtime';
import {
  STREAM_SESSION_RETENTION_MS,
  forgetStreamSessionIssuers,
  sweepStreamSessions,
} from '../../src/modules/streaming/stream-sessions.service';
import { realtime } from '../../src/realtime';
import { type ApiClient, type ErrorBody, app, loginAs } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import {
  TEST_PASSWORD,
  createOrganization,
  createRole,
  createSite,
  createUser,
  createUserWithRole,
  type TestOrganization,
} from '../helpers/factories';
import {
  FakeStreamingGateway,
  TEST_HOOK_SECRET,
  TEST_WHEP_BASE_URL,
  basicAuth,
  controlCredentials,
  createCameraWithSecret,
  enableStreaming,
  hookAuth,
  settle,
  type StreamingTestSetup,
} from '../helpers/streaming';

/**
 * Stream sessions (contract §8): issuing, the MediaMTX auth hook, every revocation trigger,
 * rate limits and the sweep. The gateway is the in-memory fake; what it would be asked to do
 * (kick, delete path) is asserted on it.
 */

type Session = {
  sessionId: string;
  cameraId: string;
  protocol: string;
  whepUrl: string;
  token: string;
  expiresAt: string;
  iceServers: unknown[];
};

type World = {
  org: TestOrganization;
  siteA: Site;
  siteB: Site;
  superAdmin: User;
  admin: User;
  operator: User;
  siteOperator: User;
  auditor: User;
  camA: Camera;
  camB: Camera;
  streaming: StreamingTestSetup;
  gateway: FakeStreamingGateway;
};

let restore: (() => void) | null = null;
afterEach(async () => {
  await settle();
  restore?.();
  restore = null;
  vi.restoreAllMocks();
});

async function world(options: Parameters<typeof enableStreaming>[0] = {}): Promise<World> {
  const streaming = enableStreaming(options);
  restore = streaming.restore;
  const org = await createOrganization();
  const orgId = org.organization.id;
  const [siteA, siteB] = await Promise.all([createSite(orgId), createSite(orgId)]);
  return {
    org,
    siteA,
    siteB,
    superAdmin: await createUserWithRole(org, 'SUPER_ADMIN'),
    admin: await createUserWithRole(org, 'ADMIN'),
    operator: await createUserWithRole(org, 'SECURITY_OPERATOR'),
    siteOperator: await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: siteA.id }),
    auditor: await createUserWithRole(org, 'AUDITOR'),
    camA: await createCameraWithSecret(orgId, siteA.id, { name: 'A1', status: 'ONLINE' }),
    camB: await createCameraWithSecret(orgId, siteB.id, { name: 'B1', status: 'ONLINE' }),
    streaming,
    gateway: streaming.gateway,
  };
}

const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error;

async function start(client: ApiClient, cameraId: string): Promise<Session> {
  const response = await client.post(`/api/v1/cameras/${cameraId}/stream-session`).expect(201);
  return (response.body as { data: Session }).data;
}

/** The body MediaMTX posts for a WHEP read with this session (docs/STREAMING.md §4.2). */
function whepRead(session: Session, camera: Camera, overrides: Record<string, unknown> = {}) {
  return {
    ip: '203.0.113.9',
    user: '',
    password: '',
    token: session.token,
    action: 'read',
    path: camera.streamPath,
    protocol: 'webrtc',
    id: '5965ef97-fe14-408a-9073-a2f4500aa36c',
    query: new URL(session.whepUrl).search.slice(1),
    userAgent: 'Mozilla/5.0 (test)',
    ...overrides,
  };
}

const hook = (body: unknown, authorization: string | null = hookAuth()) => {
  const request = supertest(app).post('/internal/mediamtx/auth').set('Origin', 'http://gateway.internal');
  if (authorization !== null) void request.set('Authorization', authorization);
  return request.send(body as object);
};

async function expectDenied(body: unknown, authorization: string | null = hookAuth()): Promise<void> {
  const response = await hook(body, authorization);
  expect(response.status).toBe(401);
  // Empty body: MediaMTX copies the body of a denial into its own log.
  expect(response.text).toBe('');
}

/** A viewer the gateway holds for this session (what a successful WHEP POST leaves behind). */
const viewerOf = (w: World, session: Session, camera: Camera) =>
  w.gateway.addViewer(camera.streamPath, new URL(session.whepUrl).search.slice(1));

// ─────────────────────────────────────────────────────────────────────────────
describe('POST /cameras/:id/stream-session', () => {
  it('issues an opaque token, stores only its hash, audits, and returns the contract shape', async () => {
    const w = await world();
    const operator = await loginAs(w.operator);
    const before = Date.now();
    const session = await start(operator, w.camA.id);

    expect(Object.keys(session).sort()).toEqual(
      ['cameraId', 'expiresAt', 'iceServers', 'protocol', 'sessionId', 'token', 'whepUrl'].sort(),
    );
    expect(session).toMatchObject({ cameraId: w.camA.id, protocol: 'WHEP', iceServers: [] });
    expect(session.whepUrl).toBe(`${TEST_WHEP_BASE_URL}/${w.camA.streamPath}/whep?sid=${session.sessionId}`);
    // base64url, 256 bits, never a ":" (MediaMTX would split it into user/password).
    expect(session.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const ttl = Date.parse(session.expiresAt) - before;
    expect(ttl).toBeGreaterThan(299_000);
    expect(ttl).toBeLessThan(305_000);

    const row = await prisma.streamSession.findUniqueOrThrow({ where: { id: session.sessionId } });
    expect(row).toMatchObject({
      organizationId: w.org.organization.id,
      cameraId: w.camA.id,
      userId: w.operator.id,
      tokenHash: sha256Hex(session.token),
      revokedAt: null,
    });
    expect(row.expiresAt.toISOString()).toBe(session.expiresAt);
    expect(JSON.stringify(row)).not.toContain(session.token);

    const [audit] = await auditRows(w.org.organization.id, 'camera.stream_started');
    expect(audit).toMatchObject({ entityType: 'camera', entityId: w.camA.id, actorUserId: w.operator.id });
    expect(audit!.metadata).toMatchObject({ streamSessionId: session.sessionId, expiresAt: session.expiresAt });
    expect(JSON.stringify(audit)).not.toContain(session.token);

    // Each call is a new session with a new token.
    const second = await start(operator, w.camA.id);
    expect(second.sessionId).not.toBe(session.sessionId);
    expect(second.token).not.toBe(session.token);
  });

  it('hands out the configured ICE servers and honours the configured TTL', async () => {
    const w = await world({ sessionTtlSeconds: 60 });
    const undo = overrideStreaming({
      iceServers: [{ urls: ['turn:turn.example.com:3478'], username: 'u', credential: 'c' }],
    });
    try {
      const before = Date.now();
      const session = await start(await loginAs(w.operator), w.camA.id);
      expect(session.iceServers).toEqual([{ urls: ['turn:turn.example.com:3478'], username: 'u', credential: 'c' }]);
      expect(Date.parse(session.expiresAt) - before).toBeLessThan(65_000);
    } finally {
      undo();
    }
  });

  it('respects the camera scope of cameras:view_live', async () => {
    const w = await world();
    await prisma.cameraAssignment.create({
      data: { organizationId: w.org.organization.id, cameraId: w.camB.id, userId: w.auditor.id },
    });
    const siteOperator = await loginAs(w.siteOperator);
    await start(siteOperator, w.camA.id);
    expect(errorOf(await siteOperator.post(`/api/v1/cameras/${w.camB.id}/stream-session`).expect(404)).code).toBe('NOT_FOUND');

    // cameras:read alone — even with an explicit assignment — does not allow watching.
    const auditor = await loginAs(w.auditor);
    expect(errorOf(await auditor.post(`/api/v1/cameras/${w.camB.id}/stream-session`).expect(403)).code).toBe('FORBIDDEN');

    // An explicit assignment extends a site-limited operator to that one camera.
    await prisma.cameraAssignment.create({
      data: { organizationId: w.org.organization.id, cameraId: w.camB.id, userId: w.siteOperator.id },
    });
    await start(siteOperator, w.camB.id);

    await siteOperator.post('/api/v1/cameras/not-a-uuid/stream-session').expect(400);
    await supertest(app).post(`/api/v1/cameras/${w.camA.id}/stream-session`).expect(403); // no CSRF, no session
    expect(await prisma.streamSession.count()).toBe(2);
  });

  it('a DISABLED camera → 409; an unreachable gateway → 503; neither creates a session', async () => {
    const w = await world();
    const operator = await loginAs(w.operator);
    await prisma.camera.update({ where: { id: w.camA.id }, data: { status: 'DISABLED' } });
    expect(errorOf(await operator.post(`/api/v1/cameras/${w.camA.id}/stream-session`).expect(409)).code).toBe('CONFLICT');

    w.gateway.down = true;
    const unavailable = await operator.post(`/api/v1/cameras/${w.camB.id}/stream-session`).expect(503);
    expect(errorOf(unavailable).code).toBe('STREAMING_UNAVAILABLE');

    expect(await prisma.streamSession.count()).toBe(0);
    expect(await auditRows(w.org.organization.id, 'camera.stream_started')).toEqual([]);

    // Cameras that are not (yet) healthy can still be requested — the player shows "offline".
    w.gateway.down = false;
    await prisma.camera.update({ where: { id: w.camB.id }, data: { status: 'OFFLINE' } });
    await start(operator, w.camB.id);
  });

  it('with streaming disabled → 503 and no gateway call at all', async () => {
    const w = await world();
    w.streaming.restore(); // back to the test default: STREAMING_ENABLED=false
    const gateway = new FakeStreamingGateway();
    restore = overrideStreaming({ gateway });

    const operator = await loginAs(w.operator);
    for (const id of [w.camA.id, '6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11']) {
      expect(errorOf(await operator.post(`/api/v1/cameras/${id}/stream-session`).expect(503)).code).toBe('STREAMING_UNAVAILABLE');
    }
    expect(gateway.calls).toEqual([]);
    expect(await prisma.streamSession.count()).toBe(0);
  });

  it('is rate-limited to 30 per minute per user', async () => {
    const w = await world();
    const operator = await loginAs(w.operator);
    for (let attempt = 0; attempt < 30; attempt += 1) await start(operator, w.camA.id);
    const limited = await operator.post(`/api/v1/cameras/${w.camA.id}/stream-session`).expect(429);
    expect(errorOf(limited).code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeDefined();
    await start(await loginAs(w.admin), w.camA.id); // another user is unaffected
    expect(await prisma.streamSession.count()).toBe(31);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('POST /internal/mediamtx/auth — gateway auth hook', () => {
  it('allows a read over WebRTC for a live token on exactly that path and answers with expireAt', async () => {
    const w = await world();
    const session = await start(await loginAs(w.operator), w.camA.id);

    const response = await hook(whepRead(session, w.camA)).expect(200);
    expect(response.body).toEqual({ expireAt: session.expiresAt });
    expect(response.headers['access-control-allow-origin']).toBeUndefined();

    // The same token may open several viewers (two tabs, a retry) — each is authorized again.
    await hook(whepRead(session, w.camA, { id: '0477bd00-415b-4cc2-af18-9d9adf5d5aef' })).expect(200);
  });

  it('rejects callers that are not the gateway (bad or missing Basic credentials)', async () => {
    const w = await world();
    const session = await start(await loginAs(w.operator), w.camA.id);
    const body = whepRead(session, w.camA);

    await expectDenied(body, null);
    await expectDenied(body, basicAuth('mediamtx', 'wrong-secret'));
    await expectDenied(body, basicAuth('mediamtx', `${TEST_HOOK_SECRET}x`));
    await expectDenied(body, basicAuth('someone', TEST_HOOK_SECRET));
    await expectDenied(body, basicAuth('', TEST_HOOK_SECRET));
    await expectDenied(body, `Bearer ${TEST_HOOK_SECRET}`);
    await expectDenied(body, `Basic ${Buffer.from(TEST_HOOK_SECRET).toString('base64')}`); // no "user:" part
    await expectDenied(body, 'Basic !!!not-base64!!!');
    // The secret in the query string (the form that leaks into gateway logs) is not accepted.
    const viaQuery = await supertest(app)
      .post(`/internal/mediamtx/auth?secret=${TEST_HOOK_SECRET}`)
      .send(body);
    expect(viaQuery.status).toBe(401);
    // Control credentials are not hook credentials.
    const control = controlCredentials();
    await expectDenied(body, basicAuth(control.user, control.password));
  });

  it('rejects everything that is not a plain viewer request for this session', async () => {
    const w = await world();
    const operator = await loginAs(w.operator);
    const session = await start(operator, w.camA.id);
    const other = await start(operator, w.camB.id);
    await hook(whepRead(session, w.camA)).expect(200);

    const denied: Array<[string, Record<string, unknown>]> = [
      ['publish (WHIP)', { action: 'publish' }],
      ['playback', { action: 'playback' }],
      ['metrics', { action: 'metrics' }],
      ['pprof', { action: 'pprof' }],
      ['unknown action', { action: 'admin' }],
      ['RTSP', { protocol: 'rtsp' }],
      ['HLS', { protocol: 'hls' }],
      ['RTMP', { protocol: 'rtmp' }],
      ['SRT', { protocol: 'srt' }],
      ['empty protocol', { protocol: '' }],
      ['another camera’s path', { path: w.camB.streamPath }],
      ['a probe path', { path: 'test_0123456789abcdef0123456789abcdef' }],
      ['an unknown path', { path: 'cam_ffffffffffffffffffffffffffffffff' }],
      ['path with a suffix', { path: `${w.camA.streamPath}/sub` }],
      ['empty path', { path: '' }],
      ['the built-in player page (id null)', { id: null }],
      ['a malformed session id', { id: 'not-a-uuid' }],
      ['no token', { token: '' }],
      ['unknown token', { token: 'A'.repeat(43) }],
      ['token of another session on this path', { token: other.token }],
      ['token only in the query string', { token: '', query: `token=${session.token}&sid=${session.sessionId}` }],
      ['user:password form (Basic or bearer with a colon)', { user: 'viewer', password: session.token }],
      ['a stripped sid', { query: '' }],
      ['a foreign sid', { query: `sid=${other.sessionId}` }],
      ['a made-up sid', { query: 'sid=6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11' }],
    ];
    for (const [label, override] of denied) {
      const response = await hook(whepRead(session, w.camA, override));
      expect(response.status, label).toBe(401);
      expect(response.text, label).toBe('');
    }
    // Missing fields, wrong types, nonsense bodies.
    for (const body of [{}, { action: 'read' }, { ...whepRead(session, w.camA), token: 12345 }, [], 'read', null]) {
      const response = await hook(body);
      expect(response.status === 401 || response.status === 400, JSON.stringify(body)).toBe(true);
    }
    // The other session's token is good for ITS camera only.
    await hook(whepRead(other, w.camB)).expect(200);
    await expectDenied(whepRead(other, w.camA));
    await expectDenied(whepRead(other, w.camA, { query: `sid=${other.sessionId}` }));
  });

  it('rejects expired and revoked sessions', async () => {
    const w = await world();
    const operator = await loginAs(w.operator);
    const expired = await start(operator, w.camA.id);
    const revoked = await start(operator, w.camA.id);
    await prisma.streamSession.update({
      where: { id: expired.sessionId },
      data: { createdAt: new Date(Date.now() - 600_000), expiresAt: new Date(Date.now() - 1_000) },
    });
    await prisma.streamSession.update({
      where: { id: revoked.sessionId },
      data: { revokedAt: new Date(), revokedReason: 'revoked_by_user' },
    });
    await expectDenied(whepRead(expired, w.camA));
    await expectDenied(whepRead(revoked, w.camA));
  });

  it('re-checks the present: disabled camera, deleted camera, disabled user, lost permission, suspended organization', async () => {
    const w = await world();
    const session = await start(await loginAs(w.siteOperator), w.camA.id);
    const body = whepRead(session, w.camA);
    await hook(body).expect(200);

    // Direct database changes on purpose: the hook must not depend on a revocation having run.
    await prisma.camera.update({ where: { id: w.camA.id }, data: { status: 'DISABLED' } });
    await expectDenied(body);
    await prisma.camera.update({ where: { id: w.camA.id }, data: { status: 'ONLINE', deletedAt: new Date() } });
    await expectDenied(body);
    await prisma.camera.update({ where: { id: w.camA.id }, data: { deletedAt: null } });
    await hook(body).expect(200);

    await prisma.user.update({ where: { id: w.siteOperator.id }, data: { status: 'DISABLED' } });
    await expectDenied(body);
    await prisma.user.update({ where: { id: w.siteOperator.id }, data: { status: 'ACTIVE' } });
    await hook(body).expect(200);

    // The operator's grant moves to the other site: camera A is out of scope now.
    await prisma.userRole.updateMany({ where: { userId: w.siteOperator.id }, data: { siteId: w.siteB.id } });
    await expectDenied(body);
    await prisma.userRole.updateMany({ where: { userId: w.siteOperator.id }, data: { siteId: w.siteA.id } });
    await hook(body).expect(200);

    await prisma.userRole.deleteMany({ where: { userId: w.siteOperator.id } });
    await expectDenied(body);
    await prisma.userRole.create({ data: { userId: w.siteOperator.id, roleId: w.org.roles.SECURITY_OPERATOR.id } });
    await hook(body).expect(200);

    await prisma.organization.update({ where: { id: w.org.organization.id }, data: { status: 'SUSPENDED' } });
    await expectDenied(body);
  });

  it('accepts the API’s own Control API calls (action "api") with the derived credentials only', async () => {
    const w = await world();
    const session = await start(await loginAs(w.operator), w.camA.id);
    const control = controlCredentials();
    const api = (overrides: Record<string, unknown> = {}) => ({
      ip: '127.0.0.1',
      user: control.user,
      password: control.password,
      token: control.password, // MediaMTX mirrors a Basic password into `token`
      action: 'api',
      path: '',
      protocol: '',
      id: null,
      query: '',
      userAgent: '',
      ...overrides,
    });

    const allowed = await hook(api()).expect(200);
    expect(allowed.body).toEqual({});

    await expectDenied(api({ password: 'wrong' }));
    await expectDenied(api({ user: 'someone-else' }));
    await expectDenied(api({ user: '', password: '', token: '' })); // anonymous Control API call
    await expectDenied(api({ user: '', password: '', token: session.token })); // a viewer token is not a control credential
    await expectDenied(api({ password: TEST_HOOK_SECRET })); // nor is the hook secret itself
    await expectDenied(api({ action: 'metrics' }));
    await expectDenied(api({ action: 'pprof' }));
    await expectDenied(api(), basicAuth('mediamtx', 'wrong-secret'));
  });

  it('denies everything while streaming is disabled, and never logs or echoes the token', async () => {
    const w = await world();
    const session = await start(await loginAs(w.operator), w.camA.id);
    const logged: unknown[][] = [];
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }

    const ok = await hook(whepRead(session, w.camA)).expect(200);
    const denied = await hook(whepRead(session, w.camB));
    expect(JSON.stringify([ok.body, denied.body, ok.headers, denied.headers])).not.toContain(session.token);
    expect(JSON.stringify(logged)).not.toContain(session.token);
    expect(JSON.stringify(logged)).not.toContain(TEST_HOOK_SECRET);

    w.streaming.restore();
    restore = null;
    await expectDenied(whepRead(session, w.camA));
    const control = controlCredentials();
    await expectDenied({ action: 'api', user: control.user, password: control.password });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('revocation', () => {
  const revokedEvents = (spy: ReturnType<typeof vi.spyOn>) =>
    (spy.mock.calls as unknown[][])
      .filter(([, event]) => event === 'stream.session_revoked')
      .map(([userId, , payload]) => ({
        userId: userId as string,
        ...(payload as { sessionId: string; cameraId: string; reason: string }),
      }));

  it('DELETE by the owner: revoked, viewer kicked, event emitted, hook closed, idempotent', async () => {
    const w = await world();
    const operator = await loginAs(w.operator);
    const mine = await start(operator, w.camA.id);
    const sameCamera = await start(await loginAs(w.admin), w.camA.id);
    const myViewer = viewerOf(w, mine, w.camA);
    const mySecondTab = viewerOf(w, mine, w.camA);
    const otherViewer = viewerOf(w, sameCamera, w.camA);
    // Same sid on a different path must not be touched (the pair path + sid identifies a viewer).
    const decoy = w.gateway.addViewer(w.camB.streamPath, `sid=${mine.sessionId}`);
    const emitted = vi.spyOn(realtime, 'emitToUser');

    await operator.delete(`/api/v1/stream-sessions/${mine.sessionId}`).expect(204);
    await settle();

    const row = await prisma.streamSession.findUniqueOrThrow({ where: { id: mine.sessionId } });
    expect(row.revokedAt).toBeInstanceOf(Date);
    expect(row.revokedReason).toBe('revoked_by_user');
    expect(w.gateway.callsOf('sessions.kick').sort()).toEqual([myViewer.id, mySecondTab.id].sort());
    expect(w.gateway.sessions.map((session) => session.id).sort()).toEqual([otherViewer.id, decoy.id].sort());
    expect(revokedEvents(emitted)).toEqual([
      { userId: w.operator.id, sessionId: mine.sessionId, cameraId: w.camA.id, reason: 'revoked_by_user' },
    ]);
    await expectDenied(whepRead(mine, w.camA));
    await hook(whepRead(sameCamera, w.camA)).expect(200);

    const audits = await auditRows(w.org.organization.id, 'camera.stream_revoked');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ entityId: w.camA.id, actorUserId: w.operator.id });
    expect(audits[0]!.metadata).toEqual({ streamSessionId: mine.sessionId, reason: 'revoked_by_user' });

    // Again: still 204, nothing new happens.
    await operator.delete(`/api/v1/stream-sessions/${mine.sessionId}`).expect(204);
    await settle();
    expect(await auditRows(w.org.organization.id, 'camera.stream_revoked')).toHaveLength(1);
    expect(revokedEvents(emitted)).toHaveLength(1);
  });

  it('DELETE by someone else: needs cameras:manage for that camera, otherwise 404', async () => {
    const w = await world();
    const session = await start(await loginAs(w.operator), w.camB.id);
    const managerRole = await createRole(w.org.organization.id, { permissions: ['cameras:read', 'cameras:manage'] });
    const siteAManager = await createUser(w.org.organization.id, { grants: [{ roleId: managerRole.id, siteId: w.siteA.id }] });
    const other = await createOrganization();
    const foreignAdmin = await createUserWithRole(other, 'SUPER_ADMIN');

    for (const user of [w.siteOperator, w.auditor, siteAManager, foreignAdmin]) {
      const response = await (await loginAs(user)).delete(`/api/v1/stream-sessions/${session.sessionId}`).expect(404);
      expect(errorOf(response).code).toBe('NOT_FOUND');
    }
    await (await loginAs(w.admin)).delete('/api/v1/stream-sessions/6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11').expect(404);
    await (await loginAs(w.admin)).delete('/api/v1/stream-sessions/nope').expect(400);
    await supertest(app).delete(`/api/v1/stream-sessions/${session.sessionId}`).expect(403); // CSRF first
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: session.sessionId } })).revokedAt).toBeNull();

    const emitted = vi.spyOn(realtime, 'emitToUser');
    const viewer = viewerOf(w, session, w.camB);
    await (await loginAs(w.admin)).delete(`/api/v1/stream-sessions/${session.sessionId}`).expect(204);
    await settle();
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: session.sessionId } })).revokedReason).toBe('revoked_by_admin');
    expect(w.gateway.callsOf('sessions.kick')).toEqual([viewer.id]);
    expect(revokedEvents(emitted)).toEqual([
      { userId: w.operator.id, sessionId: session.sessionId, cameraId: w.camB.id, reason: 'revoked_by_admin' },
    ]);
  });

  it('the owner can end a session even after losing every camera permission', async () => {
    const w = await world();
    const operator = await loginAs(w.operator);
    const session = await start(operator, w.camA.id);
    await prisma.userRole.deleteMany({ where: { userId: w.operator.id } });
    await prisma.userRole.create({ data: { userId: w.operator.id, roleId: w.org.roles.EMPLOYEE.id } });
    await operator.delete(`/api/v1/stream-sessions/${session.sessionId}`).expect(204);
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: session.sessionId } })).revokedAt).not.toBeNull();
  });

  it('disabling or deleting a camera revokes its sessions and removes the gateway path (which drops the viewers)', async () => {
    const w = await world();
    const admin = await loginAs(w.admin);
    const onA = await start(await loginAs(w.operator), w.camA.id);
    const alsoOnA = await start(await loginAs(w.siteOperator), w.camA.id);
    const onB = await start(await loginAs(w.operator), w.camB.id);
    for (const camera of [w.camA, w.camB]) {
      await w.gateway.upsertPath({ name: camera.streamPath, sourceUrl: 'rtsp://10.0.0.1:554/s', transport: 'tcp', onDemand: true });
    }
    viewerOf(w, onA, w.camA);
    viewerOf(w, alsoOnA, w.camA);
    const viewerB = viewerOf(w, onB, w.camB);
    const emitted = vi.spyOn(realtime, 'emitToUser');

    await admin.patch(`/api/v1/cameras/${w.camA.id}`, { status: 'DISABLED' }).expect(200);
    await settle();
    const rows = await prisma.streamSession.findMany({ where: { cameraId: w.camA.id } });
    expect(rows.map((row) => row.revokedReason)).toEqual(['camera_disabled', 'camera_disabled']);
    expect(w.gateway.paths.has(w.camA.streamPath)).toBe(false);
    expect(w.gateway.sessions.map((session) => session.id)).toEqual([viewerB.id]);
    expect(revokedEvents(emitted).map((event) => [event.userId, event.sessionId, event.reason]).sort()).toEqual(
      [
        [w.operator.id, onA.sessionId, 'camera_disabled'],
        [w.siteOperator.id, alsoOnA.sessionId, 'camera_disabled'],
      ].sort(),
    );
    await expectDenied(whepRead(onA, w.camA));
    const disabledAudit = (await auditRows(w.org.organization.id, 'camera.disabled'))[0]!;
    expect(disabledAudit.metadata).toMatchObject({ revokedStreamSessions: 2 });

    await admin.delete(`/api/v1/cameras/${w.camB.id}`).expect(204);
    await settle();
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: onB.sessionId } })).revokedReason).toBe('camera_deleted');
    expect(w.gateway.paths.size).toBe(0);
    expect(w.gateway.sessions).toEqual([]);
    expect(revokedEvents(emitted)).toHaveLength(3);
    await expectDenied(whepRead(onB, w.camB));
  });

  it('moving a camera to another site revokes its sessions and kicks the viewers', async () => {
    const w = await world();
    const session = await start(await loginAs(w.siteOperator), w.camA.id);
    const viewer = viewerOf(w, session, w.camA);
    await (await loginAs(w.admin)).patch(`/api/v1/cameras/${w.camA.id}`, { siteId: w.siteB.id }).expect(200);
    await settle();
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: session.sessionId } })).revokedReason).toBe('camera_moved');
    expect(w.gateway.callsOf('sessions.kick')).toEqual([viewer.id]);
  });

  it('removing an assignment revokes that user’s sessions on that camera only', async () => {
    const w = await world();
    const admin = await loginAs(w.admin);
    await admin.put(`/api/v1/cameras/${w.camB.id}/assignments`, { userIds: [w.siteOperator.id, w.auditor.id] }).expect(200);
    const siteOperator = await loginAs(w.siteOperator);
    const assigned = await start(siteOperator, w.camB.id);
    const ownSite = await start(siteOperator, w.camA.id);
    const someoneElse = await start(await loginAs(w.operator), w.camB.id);
    const kicked = viewerOf(w, assigned, w.camB);
    const kept = [viewerOf(w, ownSite, w.camA), viewerOf(w, someoneElse, w.camB)];
    const emitted = vi.spyOn(realtime, 'emitToUser');

    await admin.put(`/api/v1/cameras/${w.camB.id}/assignments`, { userIds: [w.auditor.id] }).expect(200);
    await settle();

    const reasons = Object.fromEntries(
      (await prisma.streamSession.findMany()).map((row) => [row.id, row.revokedReason]),
    );
    expect(reasons).toEqual({
      [assigned.sessionId]: 'assignment_removed',
      [ownSite.sessionId]: null,
      [someoneElse.sessionId]: null,
    });
    expect(w.gateway.callsOf('sessions.kick')).toEqual([kicked.id]);
    expect(w.gateway.sessions.map((session) => session.id).sort()).toEqual(kept.map((viewer) => viewer.id).sort());
    expect(revokedEvents(emitted)).toEqual([
      { userId: w.siteOperator.id, sessionId: assigned.sessionId, cameraId: w.camB.id, reason: 'assignment_removed' },
    ]);
    await expectDenied(whepRead(assigned, w.camB));
    const [, audit] = await auditRows(w.org.organization.id, 'camera.assignments_changed');
    expect(audit!.metadata).toMatchObject({ revokedStreamSessions: 1 });
  });

  it('disabling a user ends all of their stream sessions', async () => {
    const w = await world();
    const operator = await loginAs(w.operator);
    const first = await start(operator, w.camA.id);
    const second = await start(operator, w.camB.id);
    const untouched = await start(await loginAs(w.admin), w.camA.id);
    const viewers = [viewerOf(w, first, w.camA), viewerOf(w, second, w.camB)];
    const keep = viewerOf(w, untouched, w.camA);
    const emitted = vi.spyOn(realtime, 'emitToUser');

    await (await loginAs(w.superAdmin)).patch(`/api/v1/users/${w.operator.id}`, { status: 'DISABLED' }).expect(200);
    await settle();

    const rows = await prisma.streamSession.findMany({ where: { userId: w.operator.id } });
    expect(rows.map((row) => row.revokedReason)).toEqual(['user_disabled', 'user_disabled']);
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: untouched.sessionId } })).revokedAt).toBeNull();
    expect(w.gateway.callsOf('sessions.kick').sort()).toEqual(viewers.map((viewer) => viewer.id).sort());
    expect(w.gateway.sessions.map((session) => session.id)).toEqual([keep.id]);
    expect(revokedEvents(emitted).map((event) => event.reason)).toEqual(['user_disabled', 'user_disabled']);
    await expectDenied(whepRead(first, w.camA));
  });

  it('a role-grant change ends only the sessions the user may no longer watch', async () => {
    const w = await world();
    const operator = await loginAs(w.operator); // organization-wide operator
    const onA = await start(operator, w.camA.id);
    const onB = await start(operator, w.camB.id);
    const viewerA = viewerOf(w, onA, w.camA);
    const viewerB = viewerOf(w, onB, w.camB);
    const emitted = vi.spyOn(realtime, 'emitToUser');

    // Narrow the operator from the whole organization to site A.
    await (await loginAs(w.superAdmin))
      .patch(`/api/v1/users/${w.operator.id}`, {
        roles: [{ roleId: w.org.roles.SECURITY_OPERATOR.id, siteId: w.siteA.id }],
      })
      .expect(200);
    await settle();

    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: onA.sessionId } })).revokedAt).toBeNull();
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: onB.sessionId } })).revokedReason).toBe('permissions_changed');
    expect(w.gateway.callsOf('sessions.kick')).toEqual([viewerB.id]);
    expect(w.gateway.sessions.map((session) => session.id)).toEqual([viewerA.id]);
    expect(revokedEvents(emitted)).toEqual([
      { userId: w.operator.id, sessionId: onB.sessionId, cameraId: w.camB.id, reason: 'permissions_changed' },
    ]);
    await hook(whepRead(onA, w.camA)).expect(200);
    await expectDenied(whepRead(onB, w.camB));

    // Losing the role altogether ends the rest.
    await (await loginAs(w.superAdmin))
      .patch(`/api/v1/users/${w.operator.id}`, { roles: [{ roleId: w.org.roles.EMPLOYEE.id }] })
      .expect(200);
    await settle();
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: onA.sessionId } })).revokedReason).toBe('permissions_changed');
    expect(w.gateway.sessions).toEqual([]);
  });

  it('editing a role’s permissions ends the sessions of users who lose cameras:view_live', async () => {
    const w = await world();
    const role = await createRole(w.org.organization.id, { permissions: ['cameras:read', 'cameras:view_live'] });
    const viewerUser = await createUser(w.org.organization.id, { grants: [{ roleId: role.id }] });
    const session = await start(await loginAs(viewerUser), w.camA.id);
    const untouched = await start(await loginAs(w.operator), w.camA.id);
    const viewer = viewerOf(w, session, w.camA);
    viewerOf(w, untouched, w.camA);
    const superAdmin = await loginAs(w.superAdmin);

    // A change that keeps the permission keeps the session.
    await superAdmin.patch(`/api/v1/roles/${role.id}`, { permissions: ['cameras:read', 'cameras:view_live', 'dashboard:view'] }).expect(200);
    await settle();
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: session.sessionId } })).revokedAt).toBeNull();

    await superAdmin.patch(`/api/v1/roles/${role.id}`, { permissions: ['cameras:read'] }).expect(200);
    await settle();
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: session.sessionId } })).revokedReason).toBe('permissions_changed');
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: untouched.sessionId } })).revokedAt).toBeNull();
    expect(w.gateway.callsOf('sessions.kick')).toEqual([viewer.id]);
  });

  it('an admin-forced sign-out and a password reset end every stream session of the user', async () => {
    const w = await world();
    const superAdmin = await loginAs(w.superAdmin);

    const first = await start(await loginAs(w.operator), w.camA.id);
    const firstViewer = viewerOf(w, first, w.camA);
    await superAdmin.post(`/api/v1/users/${w.operator.id}/revoke-sessions`).expect(204);
    await settle();
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: first.sessionId } })).revokedReason).toBe('sessions_revoked');

    const second = await start(await loginAs(w.siteOperator), w.camA.id);
    const secondViewer = viewerOf(w, second, w.camA);
    await superAdmin
      .post(`/api/v1/users/${w.siteOperator.id}/reset-password`, { newPassword: 'A-brand-new-Passw0rd!' })
      .expect(204);
    await settle();
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: second.sessionId } })).revokedReason).toBe('password_reset');
    expect(w.gateway.callsOf('sessions.kick')).toEqual([firstViewer.id, secondViewer.id]);
    expect(w.gateway.sessions).toEqual([]);
  });

  it('signing out ends the stream sessions of THAT login session: hook closed, viewer kicked, event emitted', async () => {
    const w = await world();
    const laptop = await loginAs(w.operator);
    const phone = await loginAs(w.operator);
    const onLaptop = await start(laptop, w.camA.id);
    const onPhone = await start(phone, w.camA.id);
    const laptopViewer = viewerOf(w, onLaptop, w.camA);
    const phoneViewer = viewerOf(w, onPhone, w.camA);
    await hook(whepRead(onLaptop, w.camA)).expect(200);
    const emitted = vi.spyOn(realtime, 'emitToUser');

    await laptop.post('/api/v1/auth/logout').expect(204);
    await settle();

    // The token minted by the ended login session is dead, and its viewer is gone…
    await expectDenied(whepRead(onLaptop, w.camA));
    const ended = await prisma.streamSession.findUniqueOrThrow({ where: { id: onLaptop.sessionId } });
    expect(ended.revokedAt).toBeInstanceOf(Date);
    expect(ended.revokedReason).toBe('signed_out');
    expect(w.gateway.callsOf('sessions.kick')).toEqual([laptopViewer.id]);
    expect(revokedEvents(emitted)).toEqual([
      { userId: w.operator.id, sessionId: onLaptop.sessionId, cameraId: w.camA.id, reason: 'signed_out' },
    ]);
    // …while the same user's other device, still signed in, keeps watching.
    await hook(whepRead(onPhone, w.camA)).expect(200);
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: onPhone.sessionId } })).revokedAt).toBeNull();
    expect(w.gateway.sessions.map((session) => session.id)).toEqual([phoneViewer.id]);
  });

  it('changing the password signs the other devices out, and their stream sessions end with them', async () => {
    const w = await world();
    const laptop = await loginAs(w.operator);
    const phone = await loginAs(w.operator);
    const onLaptop = await start(laptop, w.camA.id);
    const onPhone = await start(phone, w.camA.id);

    await phone
      .post('/api/v1/auth/change-password', { currentPassword: TEST_PASSWORD, newPassword: 'A-brand-new-Passw0rd!' })
      .expect(204);
    await settle();

    await expectDenied(whepRead(onLaptop, w.camA));
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: onLaptop.sessionId } })).revokedReason).toBe('signed_out');
    await hook(whepRead(onPhone, w.camA)).expect(200);
  });

  it('sign-out fails closed when the issuing login session is unknown (after a restart, or another instance)', async () => {
    const w = await world();
    const laptop = await loginAs(w.operator);
    const phone = await loginAs(w.operator);
    const someoneElse = await start(await loginAs(w.admin), w.camA.id);
    const onLaptop = await start(laptop, w.camA.id);
    const onPhone = await start(phone, w.camA.id);
    forgetStreamSessionIssuers(); // what a process that did not issue them knows: nothing

    await laptop.post('/api/v1/auth/logout').expect(204);
    await settle();

    // Both of the user's sessions end — never fewer than the one that had to.
    await expectDenied(whepRead(onLaptop, w.camA));
    await expectDenied(whepRead(onPhone, w.camA));
    // Other users are not affected, and the device that is still signed in just asks again.
    await hook(whepRead(someoneElse, w.camA)).expect(200);
    const again = await start(phone, w.camA.id);
    await hook(whepRead(again, w.camA)).expect(200);
  });

  it('an unreachable gateway does not fail or delay the revocation; the sweep kicks the leftover later', async () => {
    const w = await world();
    const operator = await loginAs(w.operator);
    const session = await start(operator, w.camA.id);
    const viewer = viewerOf(w, session, w.camA);

    w.gateway.down = true;
    await operator.delete(`/api/v1/stream-sessions/${session.sessionId}`).expect(204);
    await settle();
    expect((await prisma.streamSession.findUniqueOrThrow({ where: { id: session.sessionId } })).revokedAt).not.toBeNull();
    expect(w.gateway.sessions.map((entry) => entry.id)).toEqual([viewer.id]); // still connected

    w.gateway.down = false;
    expect(await sweepStreamSessions()).toMatchObject({ kicked: 1 });
    expect(w.gateway.sessions).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('sweep job', () => {
  it('marks expired sessions, deletes old rows and kicks every viewer no live session accounts for', async () => {
    const w = await world();
    const operator = await loginAs(w.operator);
    const live = await start(operator, w.camA.id);
    const expired = await start(operator, w.camA.id);
    const revoked = await start(operator, w.camB.id);
    const ancient = await start(operator, w.camB.id);
    const now = new Date();

    await prisma.streamSession.update({
      where: { id: expired.sessionId },
      data: { createdAt: new Date(now.getTime() - 600_000), expiresAt: new Date(now.getTime() - 5_000) },
    });
    await prisma.streamSession.update({
      where: { id: revoked.sessionId },
      data: { revokedAt: new Date(now.getTime() - 1_000), revokedReason: 'revoked_by_admin' },
    });
    await prisma.streamSession.update({
      where: { id: ancient.sessionId },
      data: {
        createdAt: new Date(now.getTime() - STREAM_SESSION_RETENTION_MS - 600_000),
        expiresAt: new Date(now.getTime() - STREAM_SESSION_RETENTION_MS - 60_000),
      },
    });

    const good = viewerOf(w, live, w.camA);
    const stale = [
      viewerOf(w, expired, w.camA),
      viewerOf(w, revoked, w.camB),
      viewerOf(w, ancient, w.camB),
      w.gateway.addViewer(w.camA.streamPath, ''), // no sid at all
      w.gateway.addViewer(w.camA.streamPath, 'sid=not-a-uuid'),
      w.gateway.addViewer(w.camA.streamPath, 'sid=6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11'), // unknown session
      w.gateway.addViewer(w.camB.streamPath, `sid=${live.sessionId}`), // live session, wrong camera
    ];
    // Not ours to judge: publishers and anything outside the cam_ namespace.
    const publisher = w.gateway.addViewer(w.camA.streamPath, '');
    publisher.state = 'publish';
    const foreignPath = w.gateway.addViewer('lobby_demo', '');

    const result = await sweepStreamSessions(now);
    // "expired" counts both overdue rows; the ancient one is then deleted in the same pass.
    expect(result).toEqual({ expired: 2, deleted: 1, kicked: stale.length });
    expect(w.gateway.callsOf('sessions.kick').sort()).toEqual(stale.map((viewer) => viewer.id).sort());
    expect(w.gateway.sessions.map((session) => session.id).sort()).toEqual([good.id, publisher.id, foreignPath.id].sort());

    const rows = Object.fromEntries((await prisma.streamSession.findMany()).map((row) => [row.id, row.revokedReason]));
    expect(rows).toEqual({
      [live.sessionId]: null,
      [expired.sessionId]: 'expired',
      [revoked.sessionId]: 'revoked_by_admin',
    });

    // A second pass has nothing left to do.
    expect(await sweepStreamSessions(now)).toEqual({ expired: 0, deleted: 0, kicked: 0 });
  });

  it('still cleans the database when the gateway is unreachable or streaming is disabled', async () => {
    const w = await world();
    const session = await start(await loginAs(w.operator), w.camA.id);
    await prisma.streamSession.update({
      where: { id: session.sessionId },
      data: { createdAt: new Date(Date.now() - 600_000), expiresAt: new Date(Date.now() - 5_000) },
    });
    w.gateway.down = true;
    expect(await sweepStreamSessions()).toEqual({ expired: 1, deleted: 0, kicked: 0 });

    w.streaming.restore();
    const untouched = new FakeStreamingGateway();
    restore = overrideStreaming({ gateway: untouched });
    expect(await sweepStreamSessions()).toEqual({ expired: 0, deleted: 0, kicked: 0 });
    expect(untouched.calls).toEqual([]);
  });
});
