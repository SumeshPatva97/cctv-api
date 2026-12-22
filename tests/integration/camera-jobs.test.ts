import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Camera, Site } from '@prisma/client';
import { io as connect, type Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { logger } from '../../src/common/logger';
import { overrideStreaming } from '../../src/integrations/streaming/runtime';
import { startCameraJobs, startStreamingJobs, stopCameraJobs, stopStreamingJobs } from '../../src/jobs/camera-jobs';
import { createIntervalJob } from '../../src/jobs/interval-job';
import {
  HEALTH_CHECK_CONCURRENCY,
  HEALTH_EVENT_HEARTBEAT_MS,
  HEALTH_EVENT_RETENTION_MS,
  purgeOldHealthEvents,
  recordHealth,
  runHealthPass,
} from '../../src/modules/cameras/camera-health';
import {
  FULL_REFRESH_INTERVAL_MS,
  provisionCamera,
  reconcileGateway,
} from '../../src/modules/cameras/camera-provisioning';
import * as repository from '../../src/modules/cameras/cameras.repository';
import { findForGateway } from '../../src/modules/cameras/cameras.repository';
import { realtime, rooms } from '../../src/realtime';
import { loginAs } from '../helpers/api';
import { prisma } from '../helpers/db';
import {
  createCamera,
  createOrganization,
  createSite,
  createUserWithRole,
  type TestOrganization,
} from '../helpers/factories';
import {
  FakeStreamingGateway,
  createCameraWithSecret,
  enableStreaming,
  settle,
  type StreamingTestSetup,
} from '../helpers/streaming';

/**
 * Background work of the camera module: the reconciler (registry → gateway paths), the health
 * job (status transitions, health history, realtime hints) and the job wiring itself.
 */

let restore: (() => void) | null = null;
afterEach(async () => {
  await stopCameraJobs();
  await stopStreamingJobs();
  await settle();
  restore?.();
  restore = null;
  vi.restoreAllMocks();
});

function withStreaming(options: Parameters<typeof enableStreaming>[0] = {}): StreamingTestSetup {
  const setup = enableStreaming(options);
  restore = setup.restore;
  return setup;
}

async function orgWithSites(): Promise<{ org: TestOrganization; orgId: string; siteA: Site; siteB: Site }> {
  const org = await createOrganization();
  const orgId = org.organization.id;
  const [siteA, siteB] = await Promise.all([createSite(orgId), createSite(orgId)]);
  return { org, orgId, siteA, siteB };
}

const reload = (camera: Camera) => prisma.camera.findUniqueOrThrow({ where: { id: camera.id } });
const SOURCE = { sourceUrl: 'rtsp://10.0.0.1:554/left-over', transport: 'tcp' as const, onDemand: true };

// ─────────────────────────────────────────────────────────────────────────────
describe('reconciler', () => {
  it('pushes every enabled camera, gives new ones their first health result, and skips disabled/deleted ones', async () => {
    const { orgId, siteA, siteB } = await orgWithSites();
    const { gateway } = withStreaming();
    const pending = await createCameraWithSecret(orgId, siteA.id, { status: 'PENDING' });
    const online = await createCameraWithSecret(orgId, siteB.id, { status: 'ONLINE', lastHealthStatus: 'ONLINE' });
    const offline = await createCameraWithSecret(orgId, siteB.id, { status: 'OFFLINE', host: '10.5.5.5' });
    const disabled = await createCameraWithSecret(orgId, siteA.id, { status: 'DISABLED' });
    const deleted = await createCameraWithSecret(orgId, siteA.id, { status: 'ONLINE', deletedAt: new Date() });

    expect(await reconcileGateway()).toEqual({ ran: true, provisioned: 3, removed: 0 });

    expect([...gateway.paths.keys()].sort()).toEqual([pending.streamPath, online.streamPath, offline.streamPath].sort());
    expect(gateway.paths.get(offline.streamPath)!.input).toMatchObject({
      sourceUrl: 'rtsp://viewer-account:S3cr3t-Camera-Pass%21@10.5.5.5:554/Streaming/Channels/101',
      onDemand: true,
      transport: 'tcp',
    });
    // Only the camera that never had a path is health-checked by the reconciler itself.
    expect((await reload(pending)).status).toBe('ONLINE');
    expect((await reload(offline)).status).toBe('OFFLINE');
    expect(await prisma.cameraHealthEvent.count({ where: { cameraId: pending.id } })).toBe(1);
    expect(await prisma.cameraHealthEvent.count({ where: { cameraId: { in: [online.id, offline.id] } } })).toBe(0);
    expect((await reload(disabled)).status).toBe('DISABLED');
    expect(gateway.paths.has(disabled.streamPath)).toBe(false);
    expect(gateway.paths.has(deleted.streamPath)).toBe(false);
  });

  it('a steady state costs no path writes; a missing path is restored; everything is refreshed periodically', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    const cameras = await Promise.all(
      [1, 2, 3].map(() => createCameraWithSecret(orgId, siteA.id, { status: 'ONLINE' })),
    );
    const start = new Date('2026-11-30T10:00:00.000Z');
    expect(await reconcileGateway(start)).toMatchObject({ ran: true, provisioned: 3 });

    const writes = () => gateway.callsOf('paths.replace').length;
    const afterFirst = writes();
    expect(await reconcileGateway(new Date(start.getTime() + 30_000))).toEqual({ ran: true, provisioned: 0, removed: 0 });
    expect(writes()).toBe(afterFirst);

    await gateway.deletePath(cameras[1]!.streamPath);
    expect(await reconcileGateway(new Date(start.getTime() + 60_000))).toEqual({ ran: true, provisioned: 1, removed: 0 });
    expect(gateway.callsOf('paths.replace').at(-1)).toBe(cameras[1]!.streamPath);

    // Full refresh (re-validates DNS → IP): an identical upsert does not disturb viewers.
    const beforeRefresh = writes();
    expect(await reconcileGateway(new Date(start.getTime() + FULL_REFRESH_INTERVAL_MS + 1))).toMatchObject({ provisioned: 3 });
    expect(writes()).toBe(beforeRefresh + 3);
  });

  it('re-provisions every path after a gateway restart (paths live in the gateway’s memory only)', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    const cameras = await Promise.all(
      [1, 2].map(() => createCameraWithSecret(orgId, siteA.id, { status: 'ONLINE' })),
    );
    await reconcileGateway();
    expect(gateway.paths.size).toBe(2);

    gateway.restart();
    expect(gateway.paths.size).toBe(0);
    expect(await reconcileGateway()).toEqual({ ran: true, provisioned: 2, removed: 0 });
    expect([...gateway.paths.keys()].sort()).toEqual(cameras.map((camera) => camera.streamPath).sort());
  });

  it('removes orphaned camera paths and stale probe paths, and leaves foreign paths alone', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    const kept = await createCameraWithSecret(orgId, siteA.id, { status: 'ONLINE' });
    const disabled = await createCameraWithSecret(orgId, siteA.id, { status: 'DISABLED' });
    const deleted = await createCameraWithSecret(orgId, siteA.id, { deletedAt: new Date() });

    const orphan = 'cam_ffffffffffffffffffffffffffffffff';
    const staleProbe = 'test_00000000000000000000000000000001';
    const freshProbe = 'test_00000000000000000000000000000002';
    for (const name of [orphan, disabled.streamPath, deleted.streamPath, freshProbe, 'lobby_demo']) {
      await gateway.upsertPath({ ...SOURCE, name });
    }
    await gateway.upsertPath({ ...SOURCE, name: staleProbe, onDemand: false });
    gateway.paths.get(staleProbe)!.createdAt = new Date(Date.now() - 5 * 60_000);
    gateway.addViewer(disabled.streamPath, 'sid=whatever');

    expect(await reconcileGateway()).toEqual({ ran: true, provisioned: 1, removed: 4 });
    expect([...gateway.paths.keys()].sort()).toEqual([kept.streamPath, freshProbe, 'lobby_demo'].sort());
    expect(gateway.sessions).toEqual([]); // the viewer of the disabled camera went with its path
  });

  it('a camera that cannot be pushed ends in ERROR without stopping the pass', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming({ hosts: { 'moved.corp.example': ['127.0.0.1'] } });
    const good = await createCameraWithSecret(orgId, siteA.id, { status: 'PENDING' });
    const rebound = await createCameraWithSecret(orgId, siteA.id, { status: 'ONLINE', host: 'moved.corp.example' });
    const publicTarget = await createCameraWithSecret(orgId, siteA.id, { status: 'PENDING', host: '8.8.8.8' });
    const noSecret = await createCamera(orgId, siteA.id, { status: 'PENDING' });
    const unresolvable = await createCameraWithSecret(orgId, siteA.id, { status: 'PENDING', host: 'gone.corp.example' });
    await gateway.upsertPath({ ...SOURCE, name: rebound.streamPath }); // pushed while it was still allowed

    expect(await reconcileGateway()).toMatchObject({ ran: true, provisioned: 1 });

    expect([...gateway.paths.keys()]).toEqual([good.streamPath]);
    expect((await reload(good)).status).toBe('ONLINE');
    expect(await reload(rebound)).toMatchObject({ status: 'ERROR', lastHealthStatus: 'ERROR' });
    expect(await reload(publicTarget)).toMatchObject({ status: 'ERROR', lastHealthStatus: 'ERROR' });
    expect(await reload(noSecret)).toMatchObject({ status: 'ERROR', lastHealthStatus: 'ERROR' });
    expect(await reload(unresolvable)).toMatchObject({ status: 'OFFLINE', lastHealthStatus: 'OFFLINE' });

    const codes = Object.fromEntries(
      (await prisma.cameraHealthEvent.findMany({ where: { source: 'GATEWAY' } })).map((event) => [
        event.cameraId,
        (event.details as { code: string }).code,
      ]),
    );
    expect(codes).toEqual({
      [rebound.id]: 'TARGET_NOT_ALLOWED',
      [publicTarget.id]: 'TARGET_NOT_ALLOWED',
      [noSecret.id]: 'UNKNOWN',
      [unresolvable.id]: 'UNREACHABLE',
    });
    // No source URL ever pointed anywhere outside the allowlist.
    expect(JSON.stringify([...gateway.paths.values()])).not.toMatch(/127\.0\.0\.1|8\.8\.8\.8/);

    // Repeating the pass does not grow the history (same result → no new row).
    await reconcileGateway();
    expect(await prisma.cameraHealthEvent.count({ where: { source: 'GATEWAY' } })).toBe(4);
  });

  it('does nothing while the gateway is unreachable or streaming is disabled — and never throws', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway, restore: disable } = withStreaming();
    const camera = await createCameraWithSecret(orgId, siteA.id, { status: 'PENDING' });

    gateway.down = true;
    expect(await reconcileGateway()).toEqual({ ran: false, provisioned: 0, removed: 0 });
    expect(await provisionCamera(camera.id)).toBe('gateway_unavailable');
    expect((await reload(camera)).status).toBe('PENDING');
    expect(await prisma.cameraHealthEvent.count()).toBe(0);

    gateway.down = false;
    expect(await reconcileGateway()).toEqual({ ran: true, provisioned: 1, removed: 0 });
    expect((await reload(camera)).status).toBe('ONLINE');

    disable();
    restore = null;
    const untouched = new FakeStreamingGateway();
    restore = overrideStreaming({ gateway: untouched });
    expect(await reconcileGateway()).toEqual({ ran: false, provisioned: 0, removed: 0 });
    expect(await provisionCamera(camera.id)).toBe('skipped');
    expect(await runHealthPass()).toEqual({ checked: 0, skipped: true });
    expect(untouched.calls).toEqual([]);
  });

  it('concurrent provisioning of one camera is a single run', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    const camera = await createCameraWithSecret(orgId, siteA.id, { status: 'PENDING' });
    const results = await Promise.all([provisionCamera(camera.id), provisionCamera(camera.id), provisionCamera(camera.id)]);
    expect(results).toEqual(['provisioned', 'provisioned', 'provisioned']);
    expect(gateway.callsOf('paths.replace').filter((name) => name === camera.streamPath)).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('health job', () => {
  it('moves cameras between ONLINE / OFFLINE / ERROR, records changes only, and emits the realtime hints', async () => {
    const { org, orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    const assigned = await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: (await createSite(orgId)).id });
    const camera = await createCameraWithSecret(orgId, siteA.id, { status: 'CONFIGURING' });
    await prisma.cameraAssignment.create({ data: { organizationId: orgId, cameraId: camera.id, userId: assigned.id } });
    await gateway.upsertPath({ ...SOURCE, name: camera.streamPath });

    const toRooms = vi.spyOn(realtime, 'emitToRoom');
    const toUsers = vi.spyOn(realtime, 'emitToUser');
    const audience = [rooms.camerasAll(orgId), rooms.camerasSite(orgId, siteA.id)];
    const hints = () => ({
      rooms: toRooms.mock.calls.map(([target, event, payload]) => [target, event, payload]),
      users: toUsers.mock.calls.map(([userId, event, payload]) => [userId, event, payload]),
    });
    const events = () => prisma.cameraHealthEvent.findMany({ where: { cameraId: camera.id }, orderBy: { checkedAt: 'asc' } });

    // 1. First result: ONLINE.
    expect(await runHealthPass()).toEqual({ checked: 1, skipped: false });
    let row = await reload(camera);
    expect(row).toMatchObject({ status: 'ONLINE', lastHealthStatus: 'ONLINE' });
    expect(row.lastOnlineAt?.getTime()).toBe(row.lastHealthCheckAt?.getTime());
    const firstOnlineAt = row.lastOnlineAt!;
    expect(await events()).toMatchObject([{ status: 'ONLINE', source: 'SCHEDULED', details: { code: 'OK' } }]);
    expect(hints().rooms).toEqual([
      [audience, 'camera.status_changed', { cameraId: camera.id, status: 'ONLINE' }],
      [audience, 'camera.health_changed', { cameraId: camera.id, lastHealthStatus: 'ONLINE', checkedAt: row.lastHealthCheckAt!.toISOString() }],
    ]);
    // Explicitly assigned users have no room: they are told individually.
    expect(hints().users).toEqual([
      [assigned.id, 'camera.status_changed', { cameraId: camera.id, status: 'ONLINE' }],
      [assigned.id, 'camera.health_changed', { cameraId: camera.id, lastHealthStatus: 'ONLINE', checkedAt: row.lastHealthCheckAt!.toISOString() }],
    ]);

    // 2. Same result again: timestamp moves, no new history row, no hint.
    toRooms.mockClear();
    toUsers.mockClear();
    await runHealthPass();
    row = await reload(camera);
    expect(row.lastHealthCheckAt!.getTime()).toBeGreaterThanOrEqual(firstOnlineAt.getTime());
    expect(await events()).toHaveLength(1);
    expect(hints()).toEqual({ rooms: [], users: [] });

    // 3. The camera stops answering: OFFLINE, one new row, both hints.
    gateway.behaviour = () => ({ kind: 'error', lastError: 'dial tcp 192.168.1.10:554: i/o timeout' });
    await runHealthPass();
    row = await reload(camera);
    expect(row).toMatchObject({ status: 'OFFLINE', lastHealthStatus: 'OFFLINE' });
    expect(row.lastOnlineAt!.getTime()).toBeLessThan(row.lastHealthCheckAt!.getTime()); // lastOnlineAt is kept
    expect((await events()).map((event) => (event.details as { code: string }).code)).toEqual(['OK', 'TIMEOUT']);
    expect(hints().rooms.map(([, event, payload]) => [event, payload])).toEqual([
      ['camera.status_changed', { cameraId: camera.id, status: 'OFFLINE' }],
      ['camera.health_changed', { cameraId: camera.id, lastHealthStatus: 'OFFLINE', checkedAt: row.lastHealthCheckAt!.toISOString() }],
    ]);

    // 4. A different failure with the same status (OFFLINE → OFFLINE): history yes, hints no.
    toRooms.mockClear();
    toUsers.mockClear();
    gateway.behaviour = () => ({ kind: 'error', lastError: 'dial tcp 192.168.1.10:554: connect: connection refused' });
    await runHealthPass();
    expect((await events()).map((event) => (event.details as { code: string }).code)).toEqual(['OK', 'TIMEOUT', 'UNREACHABLE']);
    expect(hints()).toEqual({ rooms: [], users: [] });

    // 5. Wrong credentials: ERROR.
    gateway.behaviour = () => ({ kind: 'error', lastError: 'bad status code: 401 (Unauthorized)' });
    await runHealthPass();
    expect(await reload(camera)).toMatchObject({ status: 'ERROR', lastHealthStatus: 'ERROR' });

    // 6. Back online.
    gateway.behaviour = () => ({ kind: 'available', tracks: ['H264'] });
    await runHealthPass();
    row = await reload(camera);
    expect(row).toMatchObject({ status: 'ONLINE', lastHealthStatus: 'ONLINE' });
    expect(row.lastOnlineAt!.getTime()).toBeGreaterThan(firstOnlineAt.getTime());
    const history = await events();
    expect(history.map((event) => event.status)).toEqual(['ONLINE', 'OFFLINE', 'OFFLINE', 'ERROR', 'ONLINE']);
    // History rows carry fixed texts only.
    expect(JSON.stringify(history)).not.toMatch(/dial tcp|192\.168\.1\.10|status code/);
  });

  it('writes a heartbeat row at most once per hour while nothing changes, and purges old history', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    const camera = await createCameraWithSecret(orgId, siteA.id, { status: 'ONLINE' });
    await gateway.upsertPath({ ...SOURCE, name: camera.streamPath });

    await runHealthPass();
    await runHealthPass();
    await runHealthPass();
    expect(await prisma.cameraHealthEvent.count()).toBe(1);

    await prisma.cameraHealthEvent.updateMany({ data: { checkedAt: new Date(Date.now() - HEALTH_EVENT_HEARTBEAT_MS - 1_000) } });
    await runHealthPass();
    await runHealthPass();
    expect(await prisma.cameraHealthEvent.count()).toBe(2);

    await prisma.cameraHealthEvent.create({
      data: {
        organizationId: orgId,
        cameraId: camera.id,
        status: 'OFFLINE',
        checkedAt: new Date(Date.now() - HEALTH_EVENT_RETENTION_MS - 60_000),
      },
    });
    expect(await purgeOldHealthEvents()).toBe(1);
    expect(await prisma.cameraHealthEvent.count()).toBe(2);
  });

  it('does not pull a camera that is being watched right now, and probes the others briefly', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    const watched = await createCameraWithSecret(orgId, siteA.id, { status: 'ONLINE' });
    const idle = await createCameraWithSecret(orgId, siteA.id, { status: 'ONLINE' });
    for (const camera of [watched, idle]) await gateway.upsertPath({ ...SOURCE, name: camera.streamPath });
    gateway.addViewer(watched.streamPath, 'sid=x');

    expect(await runHealthPass()).toEqual({ checked: 2, skipped: false });
    // Exactly one probe path — for the idle camera — and it is gone again.
    const probes = gateway.callsOf('paths.replace').filter((name) => name.startsWith('test_'));
    expect(probes).toHaveLength(1);
    expect(gateway.callsOf('paths.delete')).toEqual(probes);
    expect([...gateway.paths.keys()].sort()).toEqual([watched.streamPath, idle.streamPath].sort());
    // The camera paths themselves stay on-demand: nothing was switched to "always pull".
    expect([...gateway.paths.values()].every((path) => path.input.onDemand)).toBe(true);
    expect((await reload(watched)).lastHealthStatus).toBe('ONLINE');
    expect((await reload(idle)).lastHealthStatus).toBe('ONLINE');
  });

  it('checks only provisioned cameras, with bounded concurrency', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    const checkedStates = ['CONFIGURING', 'ONLINE', 'OFFLINE', 'ERROR'] as const;
    const live = await Promise.all(
      Array.from({ length: 11 }, (_unused, index) =>
        createCameraWithSecret(orgId, siteA.id, { status: checkedStates[index % checkedStates.length] }),
      ),
    );
    const pending = await createCameraWithSecret(orgId, siteA.id, { status: 'PENDING' });
    const disabled = await createCameraWithSecret(orgId, siteA.id, { status: 'DISABLED' });
    const deleted = await createCameraWithSecret(orgId, siteA.id, { status: 'ONLINE', deletedAt: new Date() });

    let peak = 0;
    gateway.behaviour = async () => {
      peak = Math.max(peak, [...gateway.paths.keys()].filter((name) => name.startsWith('test_')).length);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { kind: 'available', tracks: ['H264'] };
    };
    expect(await runHealthPass()).toEqual({ checked: live.length, skipped: false });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(HEALTH_CHECK_CONCURRENCY);

    for (const camera of [pending, disabled, deleted]) {
      const row = await reload(camera);
      expect(row.lastHealthCheckAt).toBeNull();
      expect(row.status).toBe(camera.status);
    }
    expect(await prisma.camera.count({ where: { status: 'ONLINE', deletedAt: null } })).toBe(live.length);
  });

  it('is skipped entirely while the gateway is unreachable; a disable that races a check wins', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    const camera = await createCameraWithSecret(orgId, siteA.id, { status: 'ONLINE', lastHealthStatus: 'ONLINE' });

    gateway.down = true;
    expect(await runHealthPass()).toEqual({ checked: 0, skipped: true });
    expect(await reload(camera)).toMatchObject({ status: 'ONLINE', lastHealthStatus: 'ONLINE', lastHealthCheckAt: null });
    expect(await prisma.cameraHealthEvent.count()).toBe(0);

    // The operator disables the camera while its probe is in flight.
    gateway.down = false;
    gateway.behaviour = () => ({ kind: 'error', lastError: 'EOF' });
    const originalGet = gateway.getSourceState.bind(gateway);
    let disabledOnce = false;
    gateway.getSourceState = async (name) => {
      if (!disabledOnce) {
        disabledOnce = true;
        await prisma.camera.update({ where: { id: camera.id }, data: { status: 'DISABLED' } });
      }
      return originalGet(name);
    };
    await runHealthPass();
    expect((await reload(camera)).status).toBe('DISABLED');
    // …and the stale result of that check is not written onto the disabled camera.
    expect(await reload(camera)).toMatchObject({ lastHealthStatus: 'ONLINE', lastHealthCheckAt: null });
    expect(await prisma.cameraHealthEvent.count()).toBe(0);
  });

  it('a result is not lost when the camera status moves under it (first check racing a manual test)', async () => {
    const { orgId, siteA } = await orgWithSites();
    withStreaming();
    const camera = await createCameraWithSecret(orgId, siteA.id, { status: 'CONFIGURING' });
    const forGateway = (await findForGateway(prisma, camera.id))!;

    // The scheduled first check lands between the manual test's read and its write.
    const original = repository.latestHealthEvent;
    let raced = false;
    const racing = async (client: Parameters<typeof original>[0], cameraId: string) => {
      if (!raced) {
        raced = true;
        await recordHealth(forGateway, { code: 'OK', latencyMs: 12, hasAudio: false }, 'SCHEDULED');
      }
      return original(client, cameraId);
    };
    vi.spyOn(repository, 'latestHealthEvent').mockImplementation(racing as unknown as typeof original);

    const result = await recordHealth(forGateway, { code: 'OK', latencyMs: 20, hasAudio: false }, 'MANUAL_TEST');
    expect(result).toMatchObject({ code: 'OK', status: 'ONLINE' });
    expect(raced).toBe(true);

    const events = await prisma.cameraHealthEvent.findMany({ where: { cameraId: camera.id } });
    expect(events.map((event) => event.source).sort()).toEqual(['MANUAL_TEST', 'SCHEDULED']);
    const stored = await reload(camera);
    expect(stored).toMatchObject({ status: 'ONLINE', lastHealthStatus: 'ONLINE' });
    expect(stored.lastHealthCheckAt?.getTime()).toBe(result.checkedAt.getTime());
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('realtime delivery of camera events (real sockets)', () => {
  let server: Server;
  let baseUrl: string;
  const sockets: Socket[] = [];

  beforeAll(async () => {
    server = createServer(createApp());
    realtime.attach(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.close();
  });
  afterAll(async () => {
    await realtime.close();
  });

  async function join(user: { id: string; organizationId: string }): Promise<Socket> {
    const client = await loginAs(user);
    const socket = connect(baseUrl, {
      path: '/socket.io',
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      extraHeaders: { cookie: `cctv_at=${client.cookie('cctv_at')}` },
    });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    return socket;
  }
  const collect = (socket: Socket) => {
    const received: Array<[string, unknown]> = [];
    socket.onAny((event: string, payload: unknown) => received.push([event, payload]));
    return received;
  };

  it('reaches organization-wide readers, the camera’s site and assigned users — nobody else', async () => {
    const { org, orgId, siteA, siteB } = await orgWithSites();
    const { gateway } = withStreaming();
    const other = await createOrganization();
    const camera = await createCameraWithSecret(orgId, siteA.id, { status: 'CONFIGURING' });
    const assignedUser = await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: siteB.id });
    await prisma.cameraAssignment.create({ data: { organizationId: orgId, cameraId: camera.id, userId: assignedUser.id } });

    const inbox = {
      auditor: collect(await join(await createUserWithRole(org, 'AUDITOR'))),
      siteAOperator: collect(await join(await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: siteA.id }))),
      assigned: collect(await join(assignedUser)),
      siteBOperator: collect(await join(await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: siteB.id }))),
      employee: collect(await join(await createUserWithRole(org, 'EMPLOYEE'))),
      foreignAdmin: collect(await join(await createUserWithRole(other, 'SUPER_ADMIN'))),
    };

    gateway.behaviour = () => ({ kind: 'error', lastError: 'bad status code: 404 (Not Found)' });
    await runHealthPass();
    await new Promise((resolve) => setTimeout(resolve, 300));

    const row = await reload(camera);
    const expected = [
      ['camera.status_changed', { cameraId: camera.id, status: 'ERROR' }],
      ['camera.health_changed', { cameraId: camera.id, lastHealthStatus: 'ERROR', checkedAt: row.lastHealthCheckAt!.toISOString() }],
    ];
    expect(inbox.auditor).toEqual(expected);
    expect(inbox.siteAOperator).toEqual(expected);
    expect(inbox.assigned).toEqual(expected);
    expect(inbox.siteBOperator).toEqual([]);
    expect(inbox.employee).toEqual([]);
    expect(inbox.foreignAdmin).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('job wiring', () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 50));

  it('with streaming enabled the reconciler runs once at start, without blocking startup', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    const camera = await createCameraWithSecret(orgId, siteA.id, { status: 'PENDING' });

    const started = Date.now();
    startCameraJobs(logger);
    startStreamingJobs(logger);
    expect(Date.now() - started).toBeLessThan(200); // synchronous: nothing is awaited at startup
    startCameraJobs(logger); // idempotent

    await vi.waitFor(async () => expect((await reload(camera)).status).toBe('ONLINE'), { timeout: 5_000 });
    expect(gateway.paths.has(camera.streamPath)).toBe(true);
    await stopCameraJobs();
    await stopStreamingJobs();
  });

  it('an unreachable gateway does not prevent the jobs from starting or stopping', async () => {
    const { orgId, siteA } = await orgWithSites();
    const { gateway } = withStreaming();
    gateway.down = true;
    const camera = await createCameraWithSecret(orgId, siteA.id, { status: 'PENDING' });
    startCameraJobs(logger);
    startStreamingJobs(logger);
    await tick();
    await stopCameraJobs();
    await stopStreamingJobs();
    expect((await reload(camera)).status).toBe('PENDING');
  });

  it('with streaming disabled no job touches the gateway', async () => {
    const { orgId, siteA } = await orgWithSites();
    const gateway = new FakeStreamingGateway();
    restore = overrideStreaming({ gateway });
    await createCameraWithSecret(orgId, siteA.id, { status: 'PENDING' });
    startCameraJobs(logger);
    startStreamingJobs(logger);
    await tick();
    await stopCameraJobs();
    await stopStreamingJobs();
    expect(gateway.calls).toEqual([]);
  });

  it('interval jobs never overlap, survive failures and stop cleanly', async () => {
    let running = 0;
    let peak = 0;
    let runs = 0;
    const job = createIntervalJob({
      name: 'test-job',
      intervalMs: 10,
      logger,
      runOnStart: true,
      run: async () => {
        running += 1;
        peak = Math.max(peak, running);
        runs += 1;
        await new Promise((resolve) => setTimeout(resolve, 35));
        running -= 1;
        if (runs === 1) throw new Error('first pass fails');
      },
    });
    job.start();
    job.start();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await job.stop();
    const after = runs;
    expect(peak).toBe(1);
    expect(after).toBeGreaterThanOrEqual(2); // kept going after the failure
    expect(running).toBe(0); // stop() waited for the pass in flight
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(runs).toBe(after);
  });
});
