import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  eventsFor,
  issuedTokens,
  loginAs,
  realtimeEvents,
  transcript,
  type ApiSession,
  type Envelope,
  type ErrorBody,
} from './helpers/client';
import {
  configuredPaths,
  control,
  framesStalled,
  gatewayInfo,
  listViewers,
  viewersOf,
  watch,
  whepPost,
} from './helpers/gateway';
import {
  LAB,
  apiUrl,
  archiveLog,
  controlPassword,
  fullLog,
  resumeStack,
  sleep,
  startPublisher,
  startStack,
  stopAll,
  stopApi,
  stopGateway,
  stopPublisher,
  trackedPid,
  waitFor,
  type StackOptions,
} from './helpers/lab';

/**
 * REAL-GATEWAY SUITE — `npm run test:streaming` (never part of `npm test` / CI).
 *
 * Nothing is faked: the API runs as its own process on :4100 (scripts/streaming/start-api.ps1),
 * MediaMTX v1.21.4 is the gateway, a second MediaMTX fed by ffmpeg is the camera, and the viewer
 * is Microsoft Edge driven by scripts/streaming/whep-probe.mjs. The suite talks to the API over
 * HTTP like the web app (cookies, CSRF, Origin), and looks at the gateway's Control API and at
 * the database only to CHECK what the API did.
 *
 * The tests run in file order and build on each other. Cameras and users the suite creates are
 * named `e2e-<run>…` and are removed through the API at the end (and at the start of the next
 * run, should a run die half-way).
 */

const RUN = randomBytes(3).toString('hex');
const PREFIX = `e2e-${RUN}`;
const DEMO_PASSWORD = 'ChangeMe!12345';
const KEEP_RUNNING = process.env.STREAMING_E2E_KEEP === '1';
/** Loopback for the fake camera plus one black-hole address for the TIMEOUT case. */
const BLACK_HOLE = '10.255.255.1';
const STACK: StackOptions = { healthIntervalSeconds: 10, allowedCidrs: `127.0.0.1/32,${BLACK_HOLE}/32` };

const WRONG_PASSWORD = `WRONG-${RUN}-pass`;
const SPECIAL_PASSWORD = 'p@ss#w&rd=1+x';
const MISSING_RTSP_PATH = `/no-such-stream-${RUN}`;
const VIEWER_PASSWORD_INITIAL = `Initial!${RUN}-12345`;
const VIEWER_PASSWORD = `Changed!${RUN}-12345`;

type Camera = {
  id: string;
  name: string;
  siteId: string;
  status: string;
  lastHealthStatus: string | null;
  lastHealthCheckAt: string | null;
  canViewLive: boolean;
  canManage: boolean;
  connection?: { host: string; port: number; transport: string; hasCredentials: boolean };
};
type Health = {
  status: string;
  recent: Array<{ status: string; source: string; details: { code: string; message: string } | null }>;
};
type TestResult = { ok: boolean; status: string; code: string; message: string; latencyMs: number | null };
type StreamSession = {
  sessionId: string;
  cameraId: string;
  protocol: string;
  whepUrl: string;
  token: string;
  expiresAt: string;
  iceServers: unknown[];
};

const prisma = new PrismaClient({ datasources: { db: { url: LAB.databaseUrl } } });

let admin: ApiSession;
let superadmin: ApiSession;
let operator: ApiSession;
let employee: ApiSession;
let headOfficeId = '';
let warehouseId = '';
const roleIds: Record<string, string> = {};
const createdCameraIds = new Set<string>();
const createdUserIds = new Set<string>();
let runStartedAt = new Date();

/** Cameras the later tests share. */
const cam: Record<string, Camera> = {};

/** What was observed, written to `<logs>/real-gateway-evidence.json` for the run report. */
const evidence: Record<string, unknown> = {};

// ───────────────────────── helpers ─────────────────────────

async function readiness(): Promise<{ status: number; streaming: string | null }> {
  try {
    const response = await fetch(apiUrl('/health/ready'), { signal: AbortSignal.timeout(3_000) });
    const body = (await response.json()) as { checks?: { streaming?: string } };
    return { status: response.status, streaming: body.checks?.streaming ?? null };
  } catch {
    return { status: 0, streaming: null };
  }
}

async function waitUntilReady(): Promise<void> {
  const ready = await waitFor(readiness, (state) => state.status === 200 && state.streaming === 'ok', {
    timeoutMs: 60_000,
    intervalMs: 500,
  });
  if (!ready.ok) throw new Error(`API not ready with streaming ok: ${JSON.stringify(ready.value)}`);
}

type CameraInput = {
  siteId?: string;
  host?: string;
  port?: number;
  rtspPath?: string;
  username?: string | null;
  password?: string | null;
};

async function registerCamera(
  label: string,
  input: CameraInput = {},
  as: ApiSession = admin,
): Promise<Camera> {
  const response = await as.post<Envelope<Camera>>('/api/v1/cameras', {
    name: `${PREFIX} ${label}`,
    siteId: input.siteId ?? headOfficeId,
    location: 'real-gateway suite',
    host: input.host ?? LAB.fakeCamera.host,
    port: input.port ?? LAB.fakeCamera.port,
    rtspPath: input.rtspPath ?? '/h264',
    ...(input.username === null ? {} : { username: input.username ?? LAB.fakeCamera.username }),
    ...(input.password === null ? {} : { password: input.password ?? LAB.fakeCamera.password }),
  });
  if (response.status !== 201) throw new Error(`register "${label}" → ${response.status} ${response.text}`);
  createdCameraIds.add(response.body.data.id);
  return response.body.data;
}

async function deleteCamera(id: string): Promise<number> {
  const response = await admin.delete(`/api/v1/cameras/${id}`);
  if (response.status === 204) createdCameraIds.delete(id);
  return response.status;
}

const getCamera = async (id: string): Promise<Camera> =>
  (await admin.get<Envelope<Camera>>(`/api/v1/cameras/${id}`)).body.data;

const getHealth = async (id: string): Promise<Health> =>
  (await admin.get<Envelope<Health>>(`/api/v1/cameras/${id}/health`)).body.data;

async function waitForStatus(id: string, statuses: readonly string[], timeoutMs = 20_000): Promise<Camera> {
  const result = await waitFor(
    () => getCamera(id),
    (camera) => statuses.includes(camera.status),
    {
      timeoutMs,
      intervalMs: 500,
    },
  );
  if (!result.ok) {
    throw new Error(
      `camera ${id} is ${result.value.status} after ${result.elapsedMs} ms; wanted ${statuses.join('/')}`,
    );
  }
  return result.value;
}

const streamPathOf = async (cameraId: string): Promise<string> =>
  (await prisma.camera.findUniqueOrThrow({ where: { id: cameraId }, select: { streamPath: true } }))
    .streamPath;

async function startSession(as: ApiSession, cameraId: string): Promise<StreamSession> {
  const response = await as.post<Envelope<StreamSession>>(`/api/v1/cameras/${cameraId}/stream-session`);
  if (response.status !== 201) throw new Error(`stream-session → ${response.status} ${response.text}`);
  return response.body.data;
}

/** What the gateway sends to the auth hook for a WHEP POST — sent straight to the API. */
async function callHook(input: {
  token: string;
  path: string;
  sessionId: string;
  action?: string;
}): Promise<{ status: number; text: string }> {
  const response = await fetch(apiUrl('/internal/mediamtx/auth'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Basic ${Buffer.from(`${LAB.hookUser}:${LAB.hookSecret}`).toString('base64')}`,
    },
    body: JSON.stringify({
      ip: '127.0.0.1',
      user: '',
      password: '',
      token: input.token,
      action: input.action ?? 'read',
      path: input.path,
      protocol: 'webrtc',
      id: randomUUID(),
      query: `sid=${input.sessionId}`,
      userAgent: 'real-gateway-suite',
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  transcript.push({
    who: 'gateway-hook',
    method: 'POST',
    path: '/internal/mediamtx/auth',
    status: response.status,
    text,
  });
  return { status: response.status, text };
}

const pathOfWhepUrl = (whepUrl: string): string => new URL(whepUrl).pathname.split('/')[1] ?? '';

async function createViewer(label: string, grants: Array<{ roleId: string; siteId: string | null }>) {
  const email = `${PREFIX}-${label}@demo.local`;
  const created = await superadmin.post<Envelope<{ id: string }>>('/api/v1/users', {
    email,
    fullName: `${PREFIX} ${label}`,
    password: VIEWER_PASSWORD_INITIAL,
    roles: grants,
  });
  if (created.status !== 201) throw new Error(`create user ${email} → ${created.status} ${created.text}`);
  const id = created.body.data.id;
  createdUserIds.add(id);

  // A new account must change its password before it may do anything else.
  const first = await loginAs(`${label}-first-login`, email, VIEWER_PASSWORD_INITIAL);
  const changed = await first.post('/api/v1/auth/change-password', {
    currentPassword: VIEWER_PASSWORD_INITIAL,
    newPassword: VIEWER_PASSWORD,
  });
  if (changed.status !== 204)
    throw new Error(`change-password of ${email} → ${changed.status} ${changed.text}`);
  const session = await loginAs(label, email, VIEWER_PASSWORD);
  return { id, email, session };
}

type KickObservation = {
  viewersBefore: number;
  /** The browser's decoded-frame counter, read every 500 ms BEFORE the trigger. */
  framesBefore: number[];
  triggerStatus: number;
  gone: boolean;
  goneAfterMs: number;
};

/**
 * A viewer is watching in a real browser; `trigger` revokes. Proves: the gateway session is gone
 * within seconds, the browser's frames stop, the row carries the reason, and the old token is
 * refused afterwards — by the gateway and by the API's hook itself.
 */
async function expectRevocationKicksViewer(input: {
  name: string;
  viewer: ApiSession;
  cameraId: string;
  trigger: () => Promise<number>;
  reason: string;
  /** The gateway path itself is removed (camera disabled/deleted): a new WHEP is `400 not configured`. */
  pathRemoved?: boolean;
  expectRealtime?: boolean;
}): Promise<StreamSession> {
  const session = await startSession(input.viewer, input.cameraId);
  const since = Date.now();
  const result = await watch<KickObservation>(session, {
    holdMs: 9_000,
    teardown: false,
    onLive: async ({ framesDecoded }) => {
      const before = await viewersOf(session.sessionId);
      // Watch for a moment first: the kick must be seen to stop a stream that was running.
      const framesBefore: number[] = [];
      for (let reading = 0; reading < 4; reading += 1) {
        framesBefore.push((await framesDecoded()) ?? -1);
        if (reading < 3) await sleep(500);
      }
      const triggeredAt = Date.now();
      const triggerStatus = await input.trigger();
      const gone = await waitFor(
        () => viewersOf(session.sessionId),
        (viewers) => viewers.length === 0,
        {
          timeoutMs: 8_000,
          intervalMs: 100,
        },
      );
      return {
        viewersBefore: before.length,
        framesBefore,
        triggerStatus,
        gone: gone.ok,
        goneAfterMs: Date.now() - triggeredAt,
      };
    },
  });

  expect(result.outcome, `browser outcome (${result.error ?? result.http?.bodySnippet ?? ''})`).toBe('live');
  expect(result.onLive?.viewersBefore).toBe(1);
  expect(result.onLive?.triggerStatus).toBeLessThan(300);
  expect(result.onLive?.gone, 'gateway session removed after the trigger').toBe(true);
  // Before the trigger the browser was decoding (the counter rose over 1.5 s)…
  const framesBefore = result.onLive?.framesBefore ?? [];
  const framesAtKick = framesBefore[framesBefore.length - 1] ?? 0;
  expect(framesBefore[0], `frames before the kick: ${framesBefore.join(',')}`).toBeGreaterThan(0);
  expect(framesAtKick, `frames before the kick: ${framesBefore.join(',')}`).toBeGreaterThan(
    framesBefore[0]! + 5,
  );
  // …and afterwards it stands still: nothing but the frames already in flight (well under 2 s
  // of the 15 fps test stream), then no change at all, and the connection is not `connected`.
  const samples = result.holdSamples ?? [];
  expect(
    framesStalled(result.holdSamples, 4),
    `frames after the kick: ${samples.map((s) => s.framesDecoded).join(',')}`,
  ).toBe(true);
  const last = samples[samples.length - 1];
  expect(last?.framesDecoded ?? Infinity).toBeLessThan(framesAtKick + 30);
  expect(last?.connectionState).not.toBe('connected');

  const row = await prisma.streamSession.findUniqueOrThrow({ where: { id: session.sessionId } });
  expect(row.revokedAt).not.toBeNull();
  expect(row.revokedReason).toBe(input.reason);

  const again = await whepPost(session.whepUrl, session.token);
  if (input.pathRemoved) {
    expect(again.status).toBe(400);
    expect(again.error).toMatch(/not configured/);
  } else {
    expect(again.status).toBe(401);
  }
  const hook = await callHook({
    token: session.token,
    path: pathOfWhepUrl(session.whepUrl),
    sessionId: session.sessionId,
  });
  expect(hook.status).toBe(401);
  expect(hook.text).toBe('');

  const revokedEvents = eventsFor<{ sessionId: string; cameraId: string; reason: string }>(
    input.viewer.who,
    'stream.session_revoked',
    since,
  ).filter((event) => event.sessionId === session.sessionId);
  if (input.expectRealtime) {
    expect(revokedEvents).toEqual([
      { sessionId: session.sessionId, cameraId: input.cameraId, reason: input.reason },
    ]);
  }

  evidence[`revocation: ${input.name}`] = {
    gatewaySessionGoneAfterMs: result.onLive?.goneAfterMs,
    framesDecodedBeforeTrigger: framesBefore,
    framesDecodedAfterTrigger: samples.map((sample) => sample.framesDecoded),
    browserConnectionStateAtEnd: last?.connectionState,
    revokedReason: row.revokedReason,
    oldTokenNewWhep: `${again.status} ${again.error}`,
    oldTokenAtApiHook: hook.status,
    realtimeEvent: revokedEvents[0] ?? null,
  };
  return session;
}

// ───────────────────────── lifecycle ─────────────────────────

beforeAll(async () => {
  // The API must run with this suite's settings: stop a leftover one, then bring up what is missing.
  await stopApi();
  await startStack({ ...STACK, sessionTtlSeconds: 300 });
  await waitUntilReady();
  runStartedAt = new Date(Date.now() - 1_000);

  [admin, superadmin, operator, employee] = await Promise.all([
    loginAs('admin', 'admin@demo.local', DEMO_PASSWORD),
    loginAs('superadmin', 'superadmin@demo.local', DEMO_PASSWORD),
    loginAs('operator', 'operator@demo.local', DEMO_PASSWORD),
    loginAs('employee', 'employee@demo.local', DEMO_PASSWORD),
  ]);

  const sites = (await admin.get<Envelope<Array<{ id: string; name: string }>>>('/api/v1/sites?pageSize=100'))
    .body.data;
  headOfficeId = sites.find((site) => site.name === 'Head Office')?.id ?? '';
  warehouseId = sites.find((site) => site.name === 'Warehouse')?.id ?? '';
  if (!headOfficeId || !warehouseId) throw new Error('seed sites "Head Office" / "Warehouse" not found');

  const roles = (
    await superadmin.get<Envelope<Array<{ id: string; key: string | null }>>>('/api/v1/roles?pageSize=100')
  ).body.data;
  for (const role of roles) if (role.key) roleIds[role.key] = role.id;

  // Leftovers of a run that died: remove them through the API (soft delete / disable).
  for (;;) {
    const stale = (await admin.get<Envelope<Camera[]>>('/api/v1/cameras?q=e2e-&pageSize=100')).body.data;
    if (stale.length === 0) break;
    for (const camera of stale) await admin.delete(`/api/v1/cameras/${camera.id}`);
  }
  const staleUsers = (
    await superadmin.get<Envelope<Array<{ id: string; status: string }>>>(
      '/api/v1/users?q=e2e-&status=ACTIVE&pageSize=100',
    )
  ).body.data;
  for (const user of staleUsers) await superadmin.patch(`/api/v1/users/${user.id}`, { status: 'DISABLED' });

  await Promise.all([admin.connectRealtime(), operator.connectRealtime()]);
}, 720_000);

afterAll(async () => {
  try {
    for (const id of [...createdCameraIds])
      await admin.delete(`/api/v1/cameras/${id}`).catch(() => undefined);
    for (const id of [...createdUserIds]) {
      await superadmin.patch(`/api/v1/users/${id}`, { status: 'DISABLED' }).catch(() => undefined);
    }
  } finally {
    for (const session of [admin, superadmin, operator, employee]) session?.closeRealtime();
    await prisma.$disconnect();
    mkdirSync(LAB.logDir, { recursive: true });
    writeFileSync(path.join(LAB.logDir, 'real-gateway-evidence.json'), JSON.stringify(evidence, null, 2));
    if (!KEEP_RUNNING) await stopAll();
  }
}, 180_000);

// ───────────────────────── 1. provisioning and health ─────────────────────────

describe('camera registry → gateway', () => {
  it('registering a camera provisions its gateway path and it becomes ONLINE', async () => {
    const since = Date.now();
    const created = await admin.post<Envelope<Camera>>('/api/v1/cameras', {
      name: `${PREFIX} lobby`,
      siteId: headOfficeId,
      host: LAB.fakeCamera.host,
      port: LAB.fakeCamera.port,
      rtspPath: '/h264',
      username: LAB.fakeCamera.username,
      password: LAB.fakeCamera.password,
    });
    expect(created.status).toBe(201);
    const camera = created.body.data;
    createdCameraIds.add(camera.id);
    cam.h264 = camera;
    expect(camera.status).toBe('PENDING');
    expect(camera.connection).toEqual({
      host: '127.0.0.1',
      port: 8554,
      transport: 'TCP',
      hasCredentials: true,
    });
    expect(created.text).not.toMatch(/rtspPath|username|password|rtsp:|streamPath|cam_/i);

    const streamPath = await streamPathOf(camera.id);
    expect(streamPath).toMatch(/^cam_[0-9a-f]{32}$/);
    const provisioned = await waitFor(
      () => control('GET', `/v3/config/paths/get/${streamPath}`),
      (answer) => answer.status === 200,
      { timeoutMs: 10_000 },
    );
    expect(provisioned.ok, 'gateway path created').toBe(true);
    expect(provisioned.value.body).toMatchObject({
      // The gateway never gives the credentials back; host and RTSP path are what the API pushed.
      source: 'rtsp://<redacted>:<redacted>@127.0.0.1:8554/h264',
      sourceOnDemand: true,
      rtspTransport: 'tcp',
    });

    const online = await waitForStatus(camera.id, ['ONLINE']);
    expect(online.lastHealthStatus).toBe('ONLINE');
    const health = await getHealth(camera.id);
    expect(health.recent[0]).toMatchObject({
      status: 'ONLINE',
      source: 'SCHEDULED',
      details: { code: 'OK' },
    });

    const statuses = eventsFor<{ cameraId: string; status: string }>('admin', 'camera.status_changed', since)
      .filter((event) => event.cameraId === camera.id)
      .map((event) => event.status);
    expect(statuses).toEqual(expect.arrayContaining(['CONFIGURING', 'ONLINE']));

    evidence['1 register → path → ONLINE'] = {
      pathProvisionedAfterMs: provisioned.elapsedMs,
      gatewaySource: (provisioned.value.body as { source: string }).source,
      statusEvents: statuses,
      firstHealthEvent: health.recent[0],
    };
  });

  it('the scheduled health job keeps checking and follows the camera (stream lost → ERROR → back ONLINE)', async () => {
    cam.vp8 = await registerCamera('dock vp8', { siteId: warehouseId, rtspPath: '/vp8' });
    const first = await waitForStatus(cam.vp8.id, ['ONLINE']);

    // No request touches the camera: only the job can move lastHealthCheckAt.
    const ticked = await waitFor(
      () => getCamera(cam.vp8!.id),
      (camera) => camera.lastHealthCheckAt !== first.lastHealthCheckAt,
      { timeoutMs: 30_000, intervalMs: 1_000 },
    );
    expect(ticked.ok, 'lastHealthCheckAt advanced by the health job').toBe(true);
    expect(ticked.value.status).toBe('ONLINE');

    await stopPublisher('vp8');
    try {
      const lost = await waitForStatus(cam.vp8.id, ['ERROR', 'OFFLINE'], 45_000);
      const lostHealth = await getHealth(cam.vp8.id);
      expect(lost.status).toBe('ERROR');
      expect(lostHealth.recent[0]).toMatchObject({
        status: 'ERROR',
        source: 'SCHEDULED',
        details: { code: 'STREAM_NOT_FOUND' },
      });
    } finally {
      await startPublisher('vp8');
    }
    const back = await waitForStatus(cam.vp8.id, ['ONLINE'], 45_000);
    const backHealth = await getHealth(cam.vp8.id);
    expect(backHealth.recent[0]).toMatchObject({
      status: 'ONLINE',
      source: 'SCHEDULED',
      details: { code: 'OK' },
    });

    evidence['1 health job'] = {
      lastHealthCheckAtBefore: first.lastHealthCheckAt,
      lastHealthCheckAtAfterOneInterval: ticked.value.lastHealthCheckAt,
      afterPublisherStopped: 'ERROR / STREAM_NOT_FOUND (source SCHEDULED)',
      afterPublisherRestarted: back.status,
      recent: backHealth.recent
        .slice(0, 3)
        .map((event) => `${event.status}/${event.source}/${event.details?.code}`),
    };
  }, 180_000);
});

// ───────────────────────── 2. test-connection ─────────────────────────

describe('POST /cameras/:id/test-connection against real sources', () => {
  type Case = {
    label: string;
    input: CameraInput;
    expected: { ok: boolean; status: string; code: string };
    keepAs?: string;
    as?: 'admin' | 'superadmin';
    messageContains?: string;
  };
  const cases: Case[] = [
    { label: 'h264', input: { rtspPath: '/h264' }, expected: { ok: true, status: 'ONLINE', code: 'OK' } },
    { label: 'vp8', input: { rtspPath: '/vp8' }, expected: { ok: true, status: 'ONLINE', code: 'OK' } },
    {
      label: 'password that needs percent-encoding',
      input: { rtspPath: '/h264', username: 'camuser2', password: SPECIAL_PASSWORD },
      expected: { ok: true, status: 'ONLINE', code: 'OK' },
    },
    {
      label: 'h264 with an audio track',
      input: { rtspPath: '/h264-audio' },
      expected: { ok: true, status: 'ONLINE', code: 'OK' },
      messageContains: 'audio',
    },
    {
      label: 'unreachable host (closed port)',
      input: { port: 8555 },
      expected: { ok: false, status: 'OFFLINE', code: 'UNREACHABLE' },
    },
    {
      label: 'wrong credentials',
      input: { password: WRONG_PASSWORD },
      expected: { ok: false, status: 'ERROR', code: 'AUTH_FAILED' },
    },
    {
      label: 'no credentials',
      input: { username: null, password: null },
      expected: { ok: false, status: 'ERROR', code: 'AUTH_FAILED' },
    },
    {
      label: 'wrong RTSP path',
      input: { rtspPath: MISSING_RTSP_PATH },
      expected: { ok: false, status: 'ERROR', code: 'STREAM_NOT_FOUND' },
    },
    {
      label: 'path without a stream',
      input: { rtspPath: '/nosignal' },
      expected: { ok: false, status: 'ERROR', code: 'STREAM_NOT_FOUND' },
    },
    {
      label: 'unsupported codec (H.265)',
      input: { rtspPath: '/h265' },
      expected: { ok: false, status: 'ERROR', code: 'UNSUPPORTED_CODEC' },
      keepAs: 'h265',
      as: 'superadmin',
    },
    {
      label: 'silent host (black hole)',
      input: { host: BLACK_HOLE, port: 554 },
      expected: { ok: false, status: 'OFFLINE', code: 'TIMEOUT' },
      as: 'superadmin',
    },
  ];

  it.each(cases)(
    '$label → $expected.code',
    async (testCase) => {
      const caller = testCase.as === 'superadmin' ? superadmin : admin;
      const camera = await registerCamera(`test ${testCase.label}`, testCase.input);
      const started = Date.now();
      const response = await caller.post<Envelope<TestResult>>(
        `/api/v1/cameras/${camera.id}/test-connection`,
      );
      const elapsedMs = Date.now() - started;
      expect(response.status, response.text).toBe(200);
      const result = response.body.data;
      expect({ ok: result.ok, status: result.status, code: result.code }).toEqual(testCase.expected);
      if (testCase.messageContains) expect(result.message).toContain(testCase.messageContains);
      // Never an address, a URL or anything the gateway said.
      expect(response.text).not.toMatch(/rtsp|127\.0\.0\.1|10\.255|8554|8555|status code|dial tcp/i);

      // The check that follows registration (source SCHEDULED) may land before or after this one.
      const health = await getHealth(camera.id);
      const manual = health.recent.find((event) => event.source === 'MANUAL_TEST');
      expect(manual, JSON.stringify(health.recent)).toMatchObject({
        status: testCase.expected.status,
        details: { code: testCase.expected.code },
      });
      evidence['2 test-connection'] ??= {} as Record<string, string>;
      (evidence['2 test-connection'] as Record<string, string>)[testCase.label] =
        `${result.code} / ${result.status} in ${elapsedMs} ms — "${result.message}"`;

      if (testCase.keepAs) cam[testCase.keepAs] = camera;
      else expect(await deleteCamera(camera.id)).toBe(204);
    },
    40_000,
  );

  it('a target outside CAMERA_ALLOWED_CIDRS is refused before the gateway is involved', async () => {
    for (const host of ['10.0.0.5', '169.254.169.254', '192.168.1.20']) {
      const response = await admin.post<ErrorBody>('/api/v1/cameras', {
        name: `${PREFIX} not allowed`,
        siteId: headOfficeId,
        host,
        rtspPath: '/h264',
      });
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe('UNPROCESSABLE');
      expect(response.body.error.details?.[0]).toMatchObject({ path: 'host', code: 'TARGET_NOT_ALLOWED' });
    }
    const moved = await admin.patch<ErrorBody>(`/api/v1/cameras/${cam.h264!.id}`, { host: '10.0.0.5' });
    expect(moved.status).toBe(422);
    expect(moved.body.error.details?.[0]).toMatchObject({ code: 'TARGET_NOT_ALLOWED' });
  });
});

// ───────────────────────── 3. live view ─────────────────────────

describe('stream sessions: API-issued tokens against the real gateway', () => {
  it('operator gets a session; the hook admits the browser; Edge decodes H.264 frames; no audio', async () => {
    const before = Date.now();
    const session = await startSession(operator, cam.h264!.id);
    const streamPath = await streamPathOf(cam.h264!.id);
    expect(session).toMatchObject({ cameraId: cam.h264!.id, protocol: 'WHEP', iceServers: [] });
    expect(session.whepUrl).toBe(`${LAB.whepBaseUrl}/${streamPath}/whep?sid=${session.sessionId}`);
    expect(session.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const ttlMs = Date.parse(session.expiresAt) - before;
    expect(ttlMs).toBeGreaterThan(295_000);
    expect(ttlMs).toBeLessThan(302_000);

    const stored = await prisma.streamSession.findUniqueOrThrow({ where: { id: session.sessionId } });
    expect(stored.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored.tokenHash).not.toContain(session.token);
    const audit = await prisma.auditLog.findFirst({
      where: {
        action: 'camera.stream_started',
        entityId: cam.h264!.id,
        createdAt: { gte: new Date(before - 1_000) },
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit?.metadata).toMatchObject({ streamSessionId: session.sessionId });

    // The decision the gateway gets from the API for exactly this viewer.
    const hook = await callHook({ token: session.token, path: streamPath, sessionId: session.sessionId });
    expect(hook.status).toBe(200);
    expect(JSON.parse(hook.text)).toEqual({ expireAt: session.expiresAt });

    type Seen = { viewers: Awaited<ReturnType<typeof viewersOf>> };
    const result = await watch<Seen>(session, {
      holdMs: 3_000,
      onLive: async () => ({ viewers: await viewersOf(session.sessionId) }),
    });
    expect(result.outcome, result.error ?? result.http?.bodySnippet).toBe('live');
    expect(result.http?.status).toBe(201);
    expect(result.atLive?.connectionState).toBe('connected');
    expect(result.atLive?.stats?.video?.framesDecoded).toBeGreaterThan(0);
    expect(result.atLive?.videoWidth).toBe(640);
    expect(result.atLive?.stats?.video?.codec).toBe('video/H264');
    // Video only: one m=video section, no audio track offered, answered or received.
    expect(result.answerMedia.map((media) => media.kind)).toEqual(['video']);
    expect(result.atLive?.audioTracks).toBe(0);
    expect(result.final.audioTracks).toBe(0);
    // Frames keep coming while watching.
    const samples = result.holdSamples ?? [];
    expect(samples[samples.length - 1]!.framesDecoded!).toBeGreaterThan(
      result.atLive!.stats!.video!.framesDecoded,
    );

    // The gateway holds exactly one viewer for this session, labelled with it and with our expiry.
    expect(result.onLive?.viewers).toHaveLength(1);
    expect(result.onLive?.viewers[0]).toMatchObject({ path: streamPath, state: 'read' });
    expect(Date.parse(result.onLive!.viewers[0]!.expiresAt ?? '')).toBe(Date.parse(session.expiresAt));
    // The browser's own DELETE of the WHEP resource ends the gateway session.
    expect(result.final.deleteStatus).toBe(200);
    expect(await viewersOf(session.sessionId)).toHaveLength(0);

    evidence['3 live H.264'] = {
      browser: `${result.browser} ${result.browserVersion}`,
      whepPost: result.http?.status,
      connectionState: result.atLive?.connectionState,
      codec: result.atLive?.stats?.video?.codec,
      framesDecodedAtLive: result.atLive?.stats?.video?.framesDecoded,
      framesDecodedWhileWatching: samples.map((sample) => sample.framesDecoded),
      video: `${result.atLive?.videoWidth}x${result.atLive?.videoHeight}`,
      firstFrameAtMs: result.atLive?.firstFrameAtMs,
      answerMedia: result.answerMedia,
      audioTracks: result.final.audioTracks,
      gatewayViewer: result.onLive?.viewers[0],
      hookAnswer: hook.text,
    };
  });

  it('VP8 plays; H.265 is refused by the gateway for Edge (400 codecs not supported)', async () => {
    const vp8 = await watch(await startSession(admin, cam.vp8!.id), { holdMs: 1_500 });
    expect(vp8.outcome, vp8.error ?? vp8.http?.bodySnippet).toBe('live');
    expect(vp8.atLive?.stats?.video?.codec).toBe('video/VP8');
    expect(vp8.atLive?.stats?.video?.framesDecoded).toBeGreaterThan(0);

    const h265 = await watch(await startSession(admin, cam.h265!.id), { holdMs: 500 });
    expect(h265.outcome).toBe('rejected');
    expect(h265.http?.status).toBe(400);
    expect(h265.http?.bodySnippet).toMatch(/codecs not supported by client/);

    evidence['3 other codecs'] = {
      vp8: `${vp8.outcome} ${vp8.atLive?.stats?.video?.codec} framesDecoded=${vp8.atLive?.stats?.video?.framesDecoded}`,
      h265: `${h265.outcome} ${h265.http?.status} ${h265.http?.bodySnippet}`,
    };
  });

  it('a token works for its own camera and session only', async () => {
    const a = await startSession(admin, cam.h264!.id);
    const b = await startSession(admin, cam.vp8!.id);
    const pathA = pathOfWhepUrl(a.whepUrl);
    const pathB = pathOfWhepUrl(b.whepUrl);
    const gateway = LAB.whepBaseUrl;

    const [own, onB, onBWithOwnSid, withoutSid, foreignSid, unknown, none, publish, asQuery] =
      await Promise.all([
        whepPost(a.whepUrl, a.token),
        whepPost(b.whepUrl, a.token),
        whepPost(`${gateway}/${pathB}/whep?sid=${a.sessionId}`, a.token),
        whepPost(`${gateway}/${pathA}/whep`, a.token),
        whepPost(`${gateway}/${pathA}/whep?sid=${b.sessionId}`, a.token),
        whepPost(a.whepUrl, randomBytes(32).toString('base64url')),
        whepPost(a.whepUrl, null),
        whepPost(`${gateway}/${pathA}/whip?sid=${a.sessionId}`, a.token),
        whepPost(`${a.whepUrl}&token=${a.token}`, null),
      ]);
    // Authorized: the gateway gets as far as rejecting the (deliberately useless) SDP.
    expect(own.status).toBe(400);
    expect(own.error).not.toMatch(/authentication/);
    for (const denied of [onB, onBWithOwnSid, withoutSid, foreignSid, unknown, none, publish, asQuery]) {
      expect(denied.status).toBe(401);
      expect(denied.error).toBe('authentication error');
    }

    // The API's scope decides who gets a token at all.
    const outOfScope = await operator.post<ErrorBody>(`/api/v1/cameras/${cam.vp8!.id}/stream-session`);
    expect(outOfScope.status).toBe(404);
    const noPermission = await employee.post<ErrorBody>(`/api/v1/cameras/${cam.h264!.id}/stream-session`);
    expect(noPermission.status).toBe(403);
    expect((await employee.get<ErrorBody>('/api/v1/cameras')).status).toBe(403);

    for (const session of [a, b])
      expect((await admin.delete(`/api/v1/stream-sessions/${session.sessionId}`)).status).toBe(204);
    evidence['3 token scope'] = {
      ownCameraOwnSid: `${own.status} ${own.error}`,
      tokenOfAOnCameraB: onB.status,
      tokenOfAOnCameraBWithSidOfA: onBWithOwnSid.status,
      ownCameraWithoutSid: withoutSid.status,
      ownCameraWithSidOfAnotherSession: foreignSid.status,
      unknownToken: unknown.status,
      noToken: none.status,
      publishWithReadToken: publish.status,
      tokenInQueryString: asQuery.status,
      operatorOnOtherSiteCamera: outOfScope.status,
      employee: noPermission.status,
    };
  }, 60_000);
});

// ───────────────────────── 4. revocation ─────────────────────────

describe('revocation kicks the live viewer at the gateway', () => {
  it('DELETE /stream-sessions/:id by the owner', async () => {
    let sessionId = '';
    const session = await expectRevocationKicksViewer({
      name: 'DELETE /stream-sessions/:id',
      viewer: operator,
      cameraId: cam.h264!.id,
      reason: 'revoked_by_user',
      expectRealtime: true,
      trigger: async () => {
        const live = await prisma.streamSession.findFirstOrThrow({
          where: { cameraId: cam.h264!.id, revokedAt: null },
          orderBy: { createdAt: 'desc' },
        });
        sessionId = live.id;
        return (await operator.delete(`/api/v1/stream-sessions/${live.id}`)).status;
      },
    });
    expect(sessionId).toBe(session.sessionId);
    // Idempotent: ending it again is still 204.
    expect((await operator.delete(`/api/v1/stream-sessions/${session.sessionId}`)).status).toBe(204);
  }, 60_000);

  it('camera disabled → path and credentials leave the gateway; re-enabling does not revive the token', async () => {
    const camera = await registerCamera('to disable');
    await waitForStatus(camera.id, ['ONLINE']);
    const streamPath = await streamPathOf(camera.id);
    const since = Date.now();

    const session = await expectRevocationKicksViewer({
      name: 'camera disabled',
      viewer: operator,
      cameraId: camera.id,
      reason: 'camera_disabled',
      pathRemoved: true,
      expectRealtime: true,
      trigger: async () => (await admin.patch(`/api/v1/cameras/${camera.id}`, { status: 'DISABLED' })).status,
    });

    expect((await control('GET', `/v3/config/paths/get/${streamPath}`)).status).toBe(404);
    expect((await control('GET', `/v3/paths/get/${streamPath}`)).status).toBe(404);
    expect((await control('GET', `/v3/paths/static-sources/get/${streamPath}`)).status).toBe(404);
    const config = await configuredPaths();
    expect(config.paths.map((entry) => entry.name)).not.toContain(streamPath);
    expect(config.raw).not.toContain(LAB.fakeCamera.password);
    expect(
      eventsFor<{ cameraId: string; status: string }>('operator', 'camera.status_changed', since),
    ).toContainEqual({
      cameraId: camera.id,
      status: 'DISABLED',
    });
    // A disabled camera cannot be streamed by anyone.
    expect((await admin.post<ErrorBody>(`/api/v1/cameras/${camera.id}/stream-session`)).status).toBe(409);

    // Enabled again: the path comes back, the revoked token stays dead (401 from the hook).
    expect((await admin.patch(`/api/v1/cameras/${camera.id}`, { status: 'PENDING' })).status).toBe(200);
    await waitForStatus(camera.id, ['ONLINE']);
    expect((await control('GET', `/v3/config/paths/get/${streamPath}`)).status).toBe(200);
    const revived = await whepPost(session.whepUrl, session.token);
    expect(revived.status).toBe(401);
    evidence['revocation: camera disabled, then re-enabled'] = {
      gatewayConfigAfterDisable: 404,
      oldTokenAfterReEnable: revived.status,
    };
    cam.reEnabled = camera;
  }, 90_000);

  it('camera deleted → path gone from the gateway, credentials erased', async () => {
    const camera = await registerCamera('to delete');
    await waitForStatus(camera.id, ['ONLINE']);
    const streamPath = await streamPathOf(camera.id);
    expect(await prisma.cameraSecret.count({ where: { cameraId: camera.id } })).toBe(1);

    await expectRevocationKicksViewer({
      name: 'camera deleted',
      viewer: operator,
      cameraId: camera.id,
      reason: 'camera_deleted',
      pathRemoved: true,
      expectRealtime: true,
      trigger: () => deleteCamera(camera.id),
    });

    expect((await control('GET', `/v3/config/paths/get/${streamPath}`)).status).toBe(404);
    expect((await control('GET', `/v3/paths/get/${streamPath}`)).status).toBe(404);
    expect((await configuredPaths()).paths.map((entry) => entry.name)).not.toContain(streamPath);
    expect(await prisma.cameraSecret.count({ where: { cameraId: camera.id } })).toBe(0);
    expect((await admin.get(`/api/v1/cameras/${camera.id}`)).status).toBe(404);
  }, 90_000);

  it('camera assignment removed', async () => {
    // Site grant for the Warehouse only: the Head Office camera is visible through the assignment alone.
    const viewer = await createViewer('assignee', [
      { roleId: roleIds.SECURITY_OPERATOR!, siteId: warehouseId },
    ]);
    cam.assigneeViewer = { id: viewer.id } as Camera;
    expect((await viewer.session.post(`/api/v1/cameras/${cam.h264!.id}/stream-session`)).status).toBe(404);
    const assigned = await admin.put<Envelope<Array<{ userId: string }>>>(
      `/api/v1/cameras/${cam.h264!.id}/assignments`,
      {
        userIds: [viewer.id],
      },
    );
    expect(assigned.status).toBe(200);
    expect(assigned.body.data.map((row) => row.userId)).toEqual([viewer.id]);
    await viewer.session.connectRealtime();

    await expectRevocationKicksViewer({
      name: 'assignment removed',
      viewer: viewer.session,
      cameraId: cam.h264!.id,
      reason: 'assignment_removed',
      expectRealtime: true,
      trigger: async () =>
        (await admin.put(`/api/v1/cameras/${cam.h264!.id}/assignments`, { userIds: [] })).status,
    });
    expect((await viewer.session.post(`/api/v1/cameras/${cam.h264!.id}/stream-session`)).status).toBe(404);

    // The same user, still allowed on the Warehouse camera, is then disabled while watching it.
    await expectRevocationKicksViewer({
      name: 'user disabled',
      viewer: viewer.session,
      cameraId: cam.vp8!.id,
      reason: 'user_disabled',
      trigger: async () =>
        (await superadmin.patch(`/api/v1/users/${viewer.id}`, { status: 'DISABLED' })).status,
    });
    viewer.session.closeRealtime();
  }, 120_000);

  it('the viewer signs out: the stream session ends with the login session that asked for it', async () => {
    const viewer = await createViewer('signs-out', [{ roleId: roleIds.SECURITY_OPERATOR!, siteId: null }]);
    // The same person on a second device: that login session and its stream must survive.
    const elsewhere = await loginAs('signs-out-elsewhere', viewer.email, VIEWER_PASSWORD);
    const kept = await startSession(elsewhere, cam.h264!.id);

    await expectRevocationKicksViewer({
      name: 'signed out',
      viewer: viewer.session,
      cameraId: cam.h264!.id,
      reason: 'signed_out',
      trigger: async () => (await viewer.session.post('/api/v1/auth/logout')).status,
    });

    const other = await prisma.streamSession.findUniqueOrThrow({ where: { id: kept.sessionId } });
    expect(other.revokedAt).toBeNull();
    const hook = await callHook({
      token: kept.token,
      path: pathOfWhepUrl(kept.whepUrl),
      sessionId: kept.sessionId,
    });
    expect(hook.status).toBe(200);
    expect((await elsewhere.delete(`/api/v1/stream-sessions/${kept.sessionId}`)).status).toBe(204);
  }, 90_000);

  it("user's role changed (loses cameras:view_live)", async () => {
    const viewer = await createViewer('demoted', [{ roleId: roleIds.SECURITY_OPERATOR!, siteId: null }]);
    await expectRevocationKicksViewer({
      name: 'role changed',
      viewer: viewer.session,
      cameraId: cam.h264!.id,
      reason: 'permissions_changed',
      trigger: async () =>
        (
          await superadmin.patch(`/api/v1/users/${viewer.id}`, {
            roles: [{ roleId: roleIds.EMPLOYEE!, siteId: null }],
          })
        ).status,
    });
  }, 90_000);
});

// ───────────────────────── 5. expiry ─────────────────────────

describe('expiry is enforced by the gateway at the time the API gave it', () => {
  it('with STREAM_SESSION_TTL_SECONDS=30 the viewer is closed at expiresAt and the token is dead', async () => {
    archiveLog('api');
    await stopApi();
    await resumeStack({ ...STACK, sessionTtlSeconds: 30 });
    await waitUntilReady();

    const issuedAt = Date.now();
    const session = await startSession(operator, cam.h264!.id);
    const expiresAtMs = Date.parse(session.expiresAt);
    expect(expiresAtMs - issuedAt).toBeGreaterThan(28_000);
    expect(expiresAtMs - issuedAt).toBeLessThan(32_000);

    // Watch the gateway's own view of the session while the browser plays.
    let gatewayExpiresAt: string | null = null;
    let goneAtMs: number | null = null;
    let polling = true;
    const poller = (async () => {
      let seen = false;
      while (polling) {
        const viewers = await viewersOf(session.sessionId).catch(() => null);
        if (viewers && viewers.length > 0) {
          seen = true;
          gatewayExpiresAt = viewers[0]!.expiresAt;
        } else if (viewers && seen && goneAtMs === null) {
          goneAtMs = Date.now();
        }
        await sleep(200);
      }
    })();

    const result = await watch(session, { holdMs: 34_000, teardown: false });
    polling = false;
    await poller;

    expect(result.outcome, result.error ?? result.http?.bodySnippet).toBe('live');
    const samples = result.holdSamples ?? [];
    let lastProgressAt = 0;
    for (let index = 1; index < samples.length; index += 1) {
      if ((samples[index]!.framesDecoded ?? 0) > (samples[index - 1]!.framesDecoded ?? 0))
        lastProgressAt = samples[index]!.at;
    }
    // Frames were still arriving shortly before expiresAt and stopped at it (1 s sampling).
    expect(lastProgressAt).toBeGreaterThan(expiresAtMs - 3_000);
    expect(lastProgressAt).toBeLessThan(expiresAtMs + 2_500);
    expect(framesStalled(result.holdSamples, 3)).toBe(true);

    expect(Date.parse(gatewayExpiresAt ?? '')).toBe(expiresAtMs);
    expect(goneAtMs).not.toBeNull();
    expect(goneAtMs! - expiresAtMs).toBeGreaterThan(-500);
    expect(goneAtMs! - expiresAtMs).toBeLessThan(2_500);
    expect(fullLog('gateway')).toMatch(/closed: connection expired/);

    const after = await whepPost(session.whepUrl, session.token);
    expect(after.status).toBe(401);

    evidence['5 expiry (TTL 30 s)'] = {
      expiresAt: session.expiresAt,
      gatewaySessionExpiresAt: gatewayExpiresAt,
      gatewaySessionGoneRelativeToExpiryMs: goneAtMs! - expiresAtMs,
      lastFrameProgressRelativeToExpiryMs: lastProgressAt - expiresAtMs,
      framesDecodedSamples: samples.map((sample) => sample.framesDecoded),
      browserConnectionStateAtEnd: samples[samples.length - 1]?.connectionState,
      newWhepWithExpiredToken: after.status,
    };
  }, 150_000);
});

// ───────────────────────── 6. gateway outage and restart ─────────────────────────

describe('the gateway is optional for everything but live view', () => {
  let apiPidBefore: number | null = null;
  let startedBefore = '';

  it('gateway stopped → stream-session 503; camera registry and attendance keep working', async () => {
    apiPidBefore = trackedPid('api');
    startedBefore = (await gatewayInfo())?.started ?? '';
    archiveLog('gateway');
    await stopGateway();
    expect(await gatewayInfo()).toBeNull();

    const refused = await operator.post<ErrorBody>(`/api/v1/cameras/${cam.h264!.id}/stream-session`);
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe('STREAMING_UNAVAILABLE');

    const tested = await admin.post<Envelope<TestResult>>(`/api/v1/cameras/${cam.h264!.id}/test-connection`);
    expect(tested.status).toBe(200);
    expect(tested.body.data).toMatchObject({ ok: false, code: 'GATEWAY_UNAVAILABLE' });
    // A gateway problem says nothing about the camera: its status is untouched.
    expect((await getCamera(cam.h264!.id)).status).toBe('ONLINE');

    const ready = await fetch(apiUrl('/health/ready'));
    expect(ready.status).toBe(200);
    expect(((await ready.json()) as { checks: { streaming: string } }).checks.streaming).toBe('degraded');

    // Camera registry: create, list, read, update, assignments, health, delete.
    cam.duringOutage = await registerCamera('registered during outage');
    expect(cam.duringOutage.status).toBe('PENDING');
    const listed = await admin.get<Envelope<Camera[]>>(
      `/api/v1/cameras?q=${PREFIX}&pageSize=100&sort=name:asc`,
    );
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((camera) => camera.id)).toContain(cam.duringOutage.id);
    const renamed = await admin.patch<Envelope<Camera>>(`/api/v1/cameras/${cam.duringOutage.id}`, {
      name: `${PREFIX} registered during outage (renamed)`,
    });
    expect(renamed.status).toBe(200);
    expect((await admin.get(`/api/v1/cameras/${cam.duringOutage.id}/health`)).status).toBe(200);
    expect((await admin.get(`/api/v1/cameras/${cam.duringOutage.id}/assignments`)).status).toBe(200);
    const scratch = await registerCamera('deleted during outage');
    expect(await deleteCamera(scratch.id)).toBe(204);
    expect((await operator.get<Envelope<Camera[]>>('/api/v1/cameras')).status).toBe(200);

    // Attendance: read today's state and perform the action it allows.
    type Today = { state: string; allowedActions: string[] };
    const today = await employee.get<Envelope<Today>>('/api/v1/attendance/me/today');
    expect(today.status).toBe(200);
    const action = today.body.data.allowedActions[0]!;
    const endpoint = {
      CHECK_IN: '/api/v1/attendance/check-in',
      CHECK_OUT: '/api/v1/attendance/check-out',
      BREAK_START: '/api/v1/attendance/breaks/start',
      BREAK_END: '/api/v1/attendance/breaks/end',
    }[action]!;
    const acted = await employee.post<Envelope<Today>>(endpoint, {}, { 'Idempotency-Key': randomUUID() });
    expect([200, 201]).toContain(acted.status);
    expect(acted.body.data.state).not.toBe(today.body.data.state);
    expect((await employee.get('/api/v1/attendance/me')).status).toBe(200);
    expect((await admin.get('/api/v1/attendance')).status).toBe(200);
    expect((await admin.get('/api/v1/dashboard/summary')).status).toBe(200);

    evidence['6 gateway stopped'] = {
      streamSession: `${refused.status} ${refused.body.error.code}`,
      testConnection: tested.body.data.code,
      readiness: '200 streaming=degraded',
      cameraCreatedDuringOutage: cam.duringOutage.status,
      attendance: `${today.body.data.state} --${action}--> ${acted.status} ${acted.body.data.state}`,
    };
  }, 90_000);

  it('gateway restarted → the reconciler re-creates every camera path without an API restart', async () => {
    const wanted = (
      await prisma.camera.findMany({
        where: { deletedAt: null, status: { not: 'DISABLED' } },
        select: { streamPath: true },
      })
    ).map((camera) => camera.streamPath);
    expect(wanted.length).toBeGreaterThanOrEqual(4);

    await resumeStack({ ...STACK, sessionTtlSeconds: 30 });
    const restarted = await gatewayInfo();
    expect(restarted?.started).not.toBe(startedBefore);

    const reconciled = await waitFor(
      async () => (await configuredPaths()).paths.map((entry) => entry.name),
      (names) => wanted.every((name) => names.includes(name)),
      { timeoutMs: 60_000, intervalMs: 500 },
    );
    expect(
      reconciled.ok,
      `paths after ${reconciled.elapsedMs} ms: ${reconciled.value.length}/${wanted.length}`,
    ).toBe(true);
    // Nothing but the registry's paths (no orphans, no leftover probe paths once checks settle).
    expect(reconciled.value.filter((name) => name.startsWith('cam_')).sort()).toEqual([...wanted].sort());
    expect(trackedPid('api')).toBe(apiPidBefore);
    expect(fullLog('api')).toMatch(/media gateway restarted; re-provisioning every camera path/);

    // The camera registered while the gateway was away is provisioned and checked now.
    const late = await waitForStatus(cam.duringOutage!.id, ['ONLINE'], 45_000);
    expect(late.lastHealthStatus).toBe('ONLINE');

    const result = await watch(await startSession(operator, cam.h264!.id), { holdMs: 1_500 });
    expect(result.outcome, result.error ?? result.http?.bodySnippet).toBe('live');
    expect(result.atLive?.stats?.video?.framesDecoded).toBeGreaterThan(0);

    evidence['6 gateway restarted'] = {
      gatewayStartedBefore: startedBefore,
      gatewayStartedAfter: restarted?.started,
      pathsRecreatedAfterMs: reconciled.elapsedMs,
      paths: `${reconciled.value.filter((name) => name.startsWith('cam_')).length} of ${wanted.length}`,
      apiPidUnchanged: trackedPid('api') === apiPidBefore,
      cameraRegisteredDuringOutage: late.status,
      playbackAfterRestart: `${result.outcome} framesDecoded=${result.atLive?.stats?.video?.framesDecoded}`,
    };
  }, 150_000);
});

// ───────────────────────── 7. nothing secret leaves the API ─────────────────────────

describe('secrets stay inside', () => {
  it('no RTSP URL, camera credential, RTSP path or stream token in API logs (debug), responses, realtime payloads, audit rows or health events', async () => {
    expect(issuedTokens.length).toBeGreaterThan(10);
    // Let the last background work reach the log.
    await sleep(1_500);
    const apiLog = fullLog('api');
    expect(apiLog).toMatch(/"level":"debug"/);
    expect(apiLog.length).toBeGreaterThan(10_000);

    const secrets: Array<[string, string | RegExp]> = [
      ['an RTSP URL', /rtsp:\/\//i],
      ['the camera password', LAB.fakeCamera.password],
      ['the wrong camera password', WRONG_PASSWORD],
      ['the special camera password', SPECIAL_PASSWORD],
      ['the special camera password (percent-encoded)', encodeURIComponent(SPECIAL_PASSWORD)],
      ['the camera username', LAB.fakeCamera.username],
      ['an RTSP path', MISSING_RTSP_PATH],
      ['an RTSP path', '/h264-audio'],
      ['an RTSP path', '/nosignal'],
      ['a user password', VIEWER_PASSWORD],
      ['a user password', VIEWER_PASSWORD_INITIAL],
      ['a user password', DEMO_PASSWORD],
      ['the gateway hook secret', LAB.hookSecret],
      ['the Control API password', controlPassword()],
      ...issuedTokens.map((token): [string, string] => ['a stream token', token]),
    ];

    const auditRows = await prisma.auditLog.findMany({ where: { createdAt: { gte: runStartedAt } } });
    const healthRows = await prisma.cameraHealthEvent.findMany({
      where: { checkedAt: { gte: runStartedAt } },
    });
    const sessionRows = await prisma.streamSession.findMany({ where: { createdAt: { gte: runStartedAt } } });
    expect(auditRows.length).toBeGreaterThan(20);
    const haystacks: Array<[string, string]> = [
      ['the API log', apiLog],
      [
        'an API response',
        transcript.map((entry) => `${entry.method} ${entry.path} ${entry.status} ${entry.text}`).join('\n'),
      ],
      ['a realtime payload', JSON.stringify(realtimeEvents)],
      ['an audit row', JSON.stringify(auditRows)],
      ['a camera health event', JSON.stringify(healthRows)],
      ['a stream_sessions row', JSON.stringify(sessionRows)],
    ];

    const found: string[] = [];
    for (const [where, text] of haystacks) {
      for (const [what, needle] of secrets) {
        const hit = typeof needle === 'string' ? text.includes(needle) : needle.test(text);
        if (hit) found.push(`${what} in ${where}`);
      }
    }
    expect([...new Set(found)]).toEqual([]);

    // The gateway's own log (info level): tokens and camera passwords are not there either.
    const gatewayLog = fullLog('gateway');
    const gatewayFound = [LAB.fakeCamera.password, WRONG_PASSWORD, SPECIAL_PASSWORD, ...issuedTokens].filter(
      (needle) => gatewayLog.includes(needle),
    );
    expect(gatewayFound).toEqual([]);

    evidence['7 leak scan'] = {
      needles: secrets.length,
      streamTokensIssued: issuedTokens.length,
      apiLogBytes: apiLog.length,
      apiResponsesScanned: transcript.length,
      realtimePayloadsScanned: realtimeEvents.length,
      auditRowsScanned: auditRows.length,
      healthEventsScanned: healthRows.length,
      gatewayLogBytes: gatewayLog.length,
      found,
    };
  });

  it('a viewer session never outlives its accounting: no gateway viewer is left without a live stream session', async () => {
    const viewers = await listViewers();
    expect(viewers).toEqual([]);
  });
});
