import type { Camera, Site, User } from '@prisma/client';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import { deriveControlPassword } from '../../src/integrations/streaming/runtime';
import { type ApiClient, app, loginAs } from '../helpers/api';
import { auditRows, prisma, truncateAllTables } from '../helpers/db';
import {
  createOrganization,
  createSite,
  createUserWithRole,
  type TestOrganization,
} from '../helpers/factories';
import {
  TEST_HOOK_SECRET,
  basicAuth,
  controlCredentials,
  createCameraWithSecret,
  enableStreaming,
  hookAuth,
  settle,
} from '../helpers/streaming';

/**
 * Independent security review (docs/ops/SECURITY-REVIEW.md) — stream sessions and the internal
 * MediaMTX authorization hook (`POST /internal/mediamtx/auth`).
 *
 * `finding(...)` tests assert the SECURE behaviour and are skipped by default; run them with
 * SECURITY_FINDINGS=1 to see them fail against the current source.
 */
const finding = process.env.SECURITY_FINDINGS === '1' ? it : it.skip;

type Session = { sessionId: string; cameraId: string; whepUrl: string; token: string; expiresAt: string };

type World = {
  org: TestOrganization;
  siteA: Site;
  siteB: Site;
  operator: User;
  siteOperator: User;
  camA: Camera;
  camB: Camera;
};

let restore: (() => void) | null = null;

beforeEach(async () => {
  // tests/setup/setup.ts only truncates for tests/integration/**.
  await truncateAllTables();
  await resetRateLimiters();
});

afterEach(async () => {
  await settle();
  restore?.();
  restore = null;
});

async function world(): Promise<World> {
  restore = enableStreaming().restore;
  const org = await createOrganization();
  const orgId = org.organization.id;
  const [siteA, siteB] = await Promise.all([createSite(orgId), createSite(orgId)]);
  return {
    org,
    siteA,
    siteB,
    operator: await createUserWithRole(org, 'SECURITY_OPERATOR'),
    siteOperator: await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: siteA.id }),
    camA: await createCameraWithSecret(orgId, siteA.id, { name: 'A1', status: 'ONLINE' }),
    camB: await createCameraWithSecret(orgId, siteB.id, { name: 'B1', status: 'ONLINE' }),
  };
}

async function start(client: ApiClient, cameraId: string): Promise<Session> {
  const response = await client.post(`/api/v1/cameras/${cameraId}/stream-session`).expect(201);
  return (response.body as { data: Session }).data;
}

/** What MediaMTX posts for a WHEP read with this session (docs/STREAMING.md §4.2). */
const whepRead = (session: Session, camera: Camera, overrides: Record<string, unknown> = {}) => ({
  ip: '203.0.113.9',
  user: '',
  password: '',
  token: session.token,
  action: 'read',
  path: camera.streamPath,
  protocol: 'webrtc',
  id: '5965ef97-fe14-408a-9073-a2f4500aa36c',
  query: new URL(session.whepUrl).search.slice(1),
  userAgent: 'Mozilla/5.0 (security review)',
  ...overrides,
});

/** A raw caller of the hook: no cookies, no CSRF token — exactly what an outsider could send. */
function hook(body: unknown, authorization: string | null = hookAuth()) {
  const request = supertest(app).post('/internal/mediamtx/auth');
  if (authorization !== null) void request.set('Authorization', authorization);
  return request.send(body as object);
}

async function expectDenied(body: unknown, authorization: string | null = hookAuth()): Promise<void> {
  const response = await hook(body, authorization);
  expect(response.status).toBe(401);
  expect(response.text).toBe('');
  expect(response.headers['www-authenticate']).toBeUndefined();
}

describe('internal MediaMTX hook — what a caller without the shared secret can do', () => {
  it('nothing: missing, malformed and wrong credentials all get the same empty 401', async () => {
    const w = await world();
    const session = await start(await loginAs(w.operator), w.camA.id);
    const body = whepRead(session, w.camA);

    // Sanity: the genuine gateway call is allowed, so the denials below are about the caller.
    await hook(body).expect(200);

    await expectDenied(body, null);
    await expectDenied(body, 'Basic');
    await expectDenied(body, 'Basic !!!not-base64!!!');
    await expectDenied(body, `Bearer ${TEST_HOOK_SECRET}`);
    await expectDenied(body, basicAuth('mediamtx', `${TEST_HOOK_SECRET}x`));
    await expectDenied(body, basicAuth('mediamtx', TEST_HOOK_SECRET.slice(0, -1)));
    await expectDenied(body, basicAuth('mediamtx', ''));
    await expectDenied(body, basicAuth('admin', TEST_HOOK_SECRET));
    // The API's own Control-API password is a different credential and does not open the hook.
    await expectDenied(body, basicAuth('mediamtx', deriveControlPassword(TEST_HOOK_SECRET)));
    await expectDenied(body, basicAuth('cctv-api', deriveControlPassword(TEST_HOOK_SECRET)));
    // A valid viewer token is not a hook credential either.
    await expectDenied(body, basicAuth('mediamtx', session.token));
  });

  it('a session cookie + CSRF token of a super admin do not substitute for the shared secret', async () => {
    const w = await world();
    const superAdmin = await loginAs(await createUserWithRole(w.org, 'SUPER_ADMIN'));
    const session = await start(superAdmin, w.camA.id);
    const response = await superAdmin.post('/internal/mediamtx/auth', whepRead(session, w.camA));
    expect(response.status).toBe(401);
    expect(response.text).toBe('');
  });

  it('with the shared secret but without the derived control credentials, `api`/`metrics`/`pprof` are refused', async () => {
    await world();
    const control = controlCredentials();
    await hook({
      action: 'api',
      user: control.user,
      password: control.password,
      path: '',
      protocol: '',
    }).expect(200);

    await expectDenied({ action: 'api', user: '', password: '', path: '', protocol: '' });
    await expectDenied({
      action: 'api',
      user: control.user,
      password: TEST_HOOK_SECRET,
      path: '',
      protocol: '',
    });
    await expectDenied({
      action: 'api',
      user: 'mediamtx',
      password: control.password,
      path: '',
      protocol: '',
    });
    for (const action of ['metrics', 'pprof', 'playback', 'publish']) {
      await expectDenied({ action, user: control.user, password: control.password, path: '', protocol: '' });
    }
  });
});

describe('stream tokens', () => {
  it('are 256-bit opaque values stored only as a hash and never written to the audit log', async () => {
    const w = await world();
    const session = await start(await loginAs(w.operator), w.camA.id);

    expect(session.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new URL(session.whepUrl).searchParams.get('sid')).toBe(session.sessionId);
    expect(session.whepUrl).not.toContain(session.token);

    const rows = await prisma.streamSession.findMany();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(session.token);

    const audit = await auditRows(w.org.organization.id, 'camera.stream_started');
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actorUserId).toBe(w.operator.id);
    expect(audit[0]?.entityId).toBe(w.camA.id);
    expect(JSON.stringify(audit)).not.toContain(session.token);
  });

  it('only authorize a WebRTC read of their own camera path with their own session id', async () => {
    const w = await world();
    const client = await loginAs(w.operator);
    const forA = await start(client, w.camA.id);
    const forB = await start(client, w.camB.id);
    await hook(whepRead(forA, w.camA)).expect(200);

    // Another camera's path, another session's `sid`, a missing `sid`.
    await expectDenied(whepRead(forA, w.camB));
    await expectDenied(whepRead(forA, w.camA, { query: `sid=${forB.sessionId}` }));
    await expectDenied(whepRead(forA, w.camA, { query: '' }));
    // Other actions and protocols.
    for (const action of ['publish', 'playback', 'api', 'metrics', 'pprof', 'READ', '']) {
      await expectDenied(whepRead(forA, w.camA, { action }));
    }
    for (const protocol of ['rtsp', 'rtsps', 'rtmp', 'hls', 'srt', 'webrtc ', '']) {
      await expectDenied(whepRead(forA, w.camA, { protocol }));
    }
    // The token must arrive as a bearer token: not in the query, not as Basic credentials.
    await expectDenied(
      whepRead(forA, w.camA, { token: '', query: `sid=${forA.sessionId}&token=${forA.token}` }),
    );
    await expectDenied(whepRead(forA, w.camA, { user: 'viewer', password: forA.token }));
    // The gateway's built-in player page has no session id.
    await expectDenied(whepRead(forA, w.camA, { id: null }));
    // Path tricks.
    await expectDenied(whepRead(forA, w.camA, { path: `${w.camA.streamPath}/` }));
    await expectDenied(whepRead(forA, w.camA, { path: `/${w.camA.streamPath}` }));
    await expectDenied(whepRead(forA, w.camA, { path: `${w.camA.streamPath}/../${w.camB.streamPath}` }));
  });

  it('cannot be obtained for a camera outside the caller’s site or tenant (404, never 403)', async () => {
    const w = await world();
    const siteOperator = await loginAs(w.siteOperator);
    await start(siteOperator, w.camA.id);
    await siteOperator.post(`/api/v1/cameras/${w.camB.id}/stream-session`).expect(404);

    const other = await createOrganization();
    const outsider = await loginAs(await createUserWithRole(other, 'SUPER_ADMIN'));
    await outsider.post(`/api/v1/cameras/${w.camA.id}/stream-session`).expect(404);

    // …and a foreign session id cannot be ended (or probed) either.
    const session = await start(await loginAs(w.operator), w.camA.id);
    await outsider.delete(`/api/v1/stream-sessions/${session.sessionId}`).expect(404);
    await siteOperator.delete(`/api/v1/stream-sessions/${session.sessionId}`).expect(404);
    await hook(whepRead(session, w.camA)).expect(200);
  });

  it('issuing one needs the CSRF token like every other mutation', async () => {
    const w = await world();
    const client = await loginAs(w.operator);
    client.sendCsrfHeader = false;
    const response = await client.post(`/api/v1/cameras/${w.camA.id}/stream-session`);
    expect(response.status).toBe(403);
    expect(await prisma.streamSession.count()).toBe(0);
  });

  finding('C-02 signing out ends the stream sessions issued in that login session', async () => {
    const w = await world();
    const client = await loginAs(w.operator);
    const session = await start(client, w.camA.id);
    await hook(whepRead(session, w.camA)).expect(200);

    await client.post('/api/v1/auth/logout').expect(204);
    await settle();

    // After logout the login session is revoked — a stream token minted by it must die with it.
    const response = await hook(whepRead(session, w.camA));
    expect(response.status, 'the gateway hook still authorizes a viewer after the user signed out').toBe(401);
  });
});
