import type { Camera, Site, User } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/common/logger';
import { overrideStreaming } from '../../src/integrations/streaming/runtime';
import { openCameraSecret } from '../../src/modules/cameras/camera-secret';
import * as repository from '../../src/modules/cameras/cameras.repository';
import { realtime, rooms } from '../../src/realtime';
import { type ApiClient, type ErrorBody, loginAs } from '../helpers/api';
import { auditRows, prisma } from '../helpers/db';
import {
  createCamera,
  createOrganization,
  createRole,
  createSite,
  createUser,
  createUserWithRole,
  type TestOrganization,
} from '../helpers/factories';
import {
  DEFAULT_CAMERA_SECRET,
  FakeStreamingGateway,
  TEST_WHEP_BASE_URL,
  allowPrivateTargets,
  createCameraWithSecret,
  enableStreaming,
  secretNeedles,
  settle,
  type StreamingTestSetup,
} from '../helpers/streaming';

/**
 * Camera registry — docs/API-CONTRACT.md §8 and plan doc 10 §2 "Camera":
 * scope matrix, secrets never leave the server, SSRF allowlist, input validation,
 * every ConnectionTestResult code, lifecycle with and without a gateway.
 */

type World = {
  org: TestOrganization;
  siteA: Site;
  siteB: Site;
  admin: User;
  operator: User;
  siteOperator: User;
  auditor: User;
  employee: User;
  siteManager: User;
};

async function world(): Promise<World> {
  const org = await createOrganization();
  const orgId = org.organization.id;
  const [siteA, siteB] = await Promise.all([createSite(orgId), createSite(orgId)]);
  const managerRole = await createRole(orgId, { permissions: ['cameras:read', 'cameras:manage'] });
  return {
    org,
    siteA,
    siteB,
    admin: await createUserWithRole(org, 'ADMIN'),
    operator: await createUserWithRole(org, 'SECURITY_OPERATOR'),
    siteOperator: await createUserWithRole(org, 'SECURITY_OPERATOR', { siteId: siteA.id }),
    auditor: await createUserWithRole(org, 'AUDITOR'),
    employee: await createUserWithRole(org, 'EMPLOYEE'),
    siteManager: await createUser(orgId, { grants: [{ roleId: managerRole.id, siteId: siteA.id }] }),
  };
}

const validBody = (siteId: string, overrides: Record<string, unknown> = {}) => ({
  name: 'Lobby entrance',
  siteId,
  description: 'Main door',
  location: 'Ground floor',
  host: '192.168.10.21',
  port: 8554,
  transport: 'TCP',
  rtspPath: DEFAULT_CAMERA_SECRET.path,
  username: DEFAULT_CAMERA_SECRET.username,
  password: DEFAULT_CAMERA_SECRET.password,
  ...overrides,
});

type CameraBody = {
  data: Record<string, unknown> & { id: string; status: string; connection?: Record<string, unknown> };
};
const errorOf = (response: { body: unknown }) => (response.body as ErrorBody).error;

let restore: (() => void) | null = null;
afterEach(async () => {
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

// ─────────────────────────────────────────────────────────────────────────────
describe('create / read / update / delete (streaming disabled — the test default)', () => {
  let w: World;
  let admin: ApiClient;
  let idleGateway: FakeStreamingGateway;

  beforeEach(async () => {
    w = await world();
    admin = await loginAs(w.admin);
    // A gateway object is installed, but streaming stays disabled: it must never be called.
    idleGateway = new FakeStreamingGateway();
    const undoPolicy = allowPrivateTargets();
    const undoGateway = overrideStreaming({ gateway: idleGateway });
    restore = () => {
      undoGateway();
      undoPolicy();
    };
  });

  it('registers a camera as PENDING and returns exactly the contract shape', async () => {
    const response = await admin.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201);
    const camera = (response.body as CameraBody).data;

    expect(Object.keys(camera).sort()).toEqual(
      [
        'canManage',
        'canViewLive',
        'connection',
        'createdAt',
        'description',
        'id',
        'lastHealthCheckAt',
        'lastHealthStatus',
        'lastOnlineAt',
        'location',
        'name',
        'provider',
        'site',
        'siteId',
        'status',
        'type',
        'updatedAt',
      ].sort(),
    );
    expect(camera).toMatchObject({
      name: 'Lobby entrance',
      description: 'Main door',
      location: 'Ground floor',
      siteId: w.siteA.id,
      site: { id: w.siteA.id, name: w.siteA.name },
      type: 'IP_CAMERA',
      provider: 'GENERIC_RTSP',
      status: 'PENDING',
      lastHealthStatus: null,
      lastHealthCheckAt: null,
      lastOnlineAt: null,
      canViewLive: true,
      canManage: true,
      connection: { host: '192.168.10.21', port: 8554, transport: 'TCP', hasCredentials: true },
    });
    expect(Object.keys(camera.connection!).sort()).toEqual(['hasCredentials', 'host', 'port', 'transport']);

    const row = await prisma.camera.findUniqueOrThrow({
      where: { id: camera.id },
      include: { secret: true },
    });
    expect(row.streamPath).toMatch(/^cam_[0-9a-f]{32}$/);
    expect(row.createdById).toBe(w.admin.id);
    expect(row.organizationId).toBe(w.org.organization.id);

    // The secret is stored encrypted, bound to this camera, and decrypts to what was sent.
    expect(row.secret!.encryptedConfig.startsWith('c1.')).toBe(true);
    for (const needle of secretNeedles()) expect(row.secret!.encryptedConfig).not.toContain(needle);
    expect(openCameraSecret(row.id, row.secret)).toEqual(DEFAULT_CAMERA_SECRET);
    expect(() => openCameraSecret('00000000-0000-4000-8000-000000000000', row.secret)).toThrow(
      'camera secret is missing or unreadable',
    );
  });

  it('applies defaults (port 554, TCP, IP_CAMERA) and stores "no credentials" as such', async () => {
    const response = await admin
      .post('/api/v1/cameras', { name: 'Dock', siteId: w.siteA.id, host: '10.1.2.3', rtspPath: '/live' })
      .expect(201);
    const camera = (response.body as CameraBody).data;
    expect(camera).toMatchObject({
      description: null,
      location: null,
      type: 'IP_CAMERA',
      connection: { host: '10.1.2.3', port: 554, transport: 'TCP', hasCredentials: false },
    });
    const secret = await prisma.cameraSecret.findUniqueOrThrow({ where: { cameraId: camera.id } });
    expect(secret.encryptedConfig.startsWith('c0.')).toBe(true);
    expect(openCameraSecret(camera.id, secret)).toEqual({ path: '/live', username: null, password: null });
  });

  it('with STREAMING_ENABLED=false the camera stays PENDING and the gateway is never contacted', async () => {
    const created = (await admin.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201))
      .body as CameraBody;
    await admin.patch(`/api/v1/cameras/${created.data.id}`, { port: 8556, transport: 'UDP' }).expect(200);
    await admin.patch(`/api/v1/cameras/${created.data.id}`, { status: 'DISABLED' }).expect(200);
    await admin.patch(`/api/v1/cameras/${created.data.id}`, { status: 'PENDING' }).expect(200);
    await settle();

    const fetched = (await admin.get(`/api/v1/cameras/${created.data.id}`).expect(200)).body as CameraBody;
    expect(fetched.data.status).toBe('PENDING');

    const test = await admin.post(`/api/v1/cameras/${created.data.id}/test-connection`).expect(200);
    expect((test.body as { data: Record<string, unknown> }).data).toMatchObject({
      ok: false,
      status: 'ERROR',
      code: 'GATEWAY_UNAVAILABLE',
      latencyMs: null,
    });
    const session = await admin.post(`/api/v1/cameras/${created.data.id}/stream-session`).expect(503);
    expect(errorOf(session).code).toBe('STREAMING_UNAVAILABLE');

    await admin.delete(`/api/v1/cameras/${created.data.id}`).expect(204);
    await settle();
    expect(idleGateway.calls).toEqual([]);
    // A gateway outage is not a camera fault: nothing was written to the health history.
    expect(await prisma.cameraHealthEvent.count()).toBe(0);
  });

  it('updates metadata; an omitted password keeps the stored one, null removes it', async () => {
    const id = ((await admin.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201)).body as CameraBody)
      .data.id;

    const renamed = await admin
      .patch(`/api/v1/cameras/${id}`, {
        name: 'Lobby 2',
        location: null,
        type: 'NVR_CHANNEL',
        username: 'other-user',
      })
      .expect(200);
    expect((renamed.body as CameraBody).data).toMatchObject({
      name: 'Lobby 2',
      location: null,
      type: 'NVR_CHANNEL',
      connection: { hasCredentials: true },
    });
    let secret = await prisma.cameraSecret.findUniqueOrThrow({ where: { cameraId: id } });
    expect(openCameraSecret(id, secret)).toEqual({
      path: DEFAULT_CAMERA_SECRET.path,
      username: 'other-user',
      password: DEFAULT_CAMERA_SECRET.password,
    });

    const cleared = await admin
      .patch(`/api/v1/cameras/${id}`, { username: null, password: null })
      .expect(200);
    expect((cleared.body as CameraBody).data.connection).toMatchObject({ hasCredentials: false });
    secret = await prisma.cameraSecret.findUniqueOrThrow({ where: { cameraId: id } });
    expect(secret.encryptedConfig.startsWith('c0.')).toBe(true);
    expect(openCameraSecret(id, secret)).toEqual({
      path: DEFAULT_CAMERA_SECRET.path,
      username: null,
      password: null,
    });

    const moved = await admin
      .patch(`/api/v1/cameras/${id}`, { rtspPath: '/cam/realmonitor?channel=2' })
      .expect(200);
    expect(JSON.stringify(moved.body)).not.toContain('realmonitor');
    secret = await prisma.cameraSecret.findUniqueOrThrow({ where: { cameraId: id } });
    expect(openCameraSecret(id, secret).path).toBe('/cam/realmonitor?channel=2');
  });

  it('disables and re-enables; every mutation is audited without host, path or credentials', async () => {
    const id = ((await admin.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201)).body as CameraBody)
      .data.id;
    const disabled = await admin.patch(`/api/v1/cameras/${id}`, { status: 'DISABLED' }).expect(200);
    expect((disabled.body as CameraBody).data).toMatchObject({ status: 'DISABLED', canViewLive: false });
    const enabled = await admin.patch(`/api/v1/cameras/${id}`, { status: 'PENDING' }).expect(200);
    expect((enabled.body as CameraBody).data).toMatchObject({ status: 'PENDING', canViewLive: true });
    await admin
      .patch(`/api/v1/cameras/${id}`, {
        host: '10.4.4.4',
        username: 'another-user',
        password: 'another-Pass-9',
      })
      .expect(200);
    await admin.delete(`/api/v1/cameras/${id}`).expect(204);

    const rows = await auditRows(w.org.organization.id);
    expect(rows.map((row) => row.action)).toEqual([
      'camera.created',
      'camera.disabled',
      'camera.enabled',
      'camera.updated',
      'camera.deleted',
    ]);
    expect(rows.every((row) => row.entityType === 'camera' && row.entityId === id)).toBe(true);
    expect(rows.every((row) => row.actorUserId === w.admin.id)).toBe(true);
    expect(rows[3]!.metadata).toMatchObject({ connectionChanged: true, loginStored: true });

    const serialized = JSON.stringify(rows);
    for (const needle of [
      ...secretNeedles(),
      'another-user',
      'another-Pass-9',
      '192.168.10.21',
      '10.4.4.4',
    ]) {
      expect(serialized, needle).not.toContain(needle);
    }
  });

  it('soft-deletes: gone from the API, row kept, credentials erased', async () => {
    const id = ((await admin.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201)).body as CameraBody)
      .data.id;
    await admin.delete(`/api/v1/cameras/${id}`).expect(204);

    expect(errorOf(await admin.get(`/api/v1/cameras/${id}`).expect(404)).code).toBe('NOT_FOUND');
    await admin.patch(`/api/v1/cameras/${id}`, { name: 'x' }).expect(404);
    await admin.delete(`/api/v1/cameras/${id}`).expect(404);
    await admin.get(`/api/v1/cameras/${id}/health`).expect(404);
    await admin.post(`/api/v1/cameras/${id}/test-connection`).expect(404);
    expect(((await admin.get('/api/v1/cameras').expect(200)).body as { data: unknown[] }).data).toEqual([]);

    const row = await prisma.camera.findUniqueOrThrow({ where: { id } });
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(row.status).toBe('DISABLED');
    expect(await prisma.cameraSecret.count({ where: { cameraId: id } })).toBe(0);
  });

  it('lists with filters, search, sort and pagination', async () => {
    const orgId = w.org.organization.id;
    await createCamera(orgId, w.siteA.id, { name: 'Alpha gate', status: 'ONLINE', location: 'North' });
    await createCamera(orgId, w.siteA.id, { name: 'Bravo dock', status: 'OFFLINE', description: 'gate two' });
    await createCamera(orgId, w.siteB.id, { name: 'Charlie hall', status: 'ONLINE' });
    await createCamera(orgId, w.siteB.id, { name: 'Deleted', deletedAt: new Date() });

    const names = async (query: string) =>
      (
        (await admin.get(`/api/v1/cameras${query}`).expect(200)).body as { data: Array<{ name: string }> }
      ).data.map((camera) => camera.name);
    expect(await names('')).toEqual(['Alpha gate', 'Bravo dock', 'Charlie hall']);
    expect(await names('?sort=name:desc')).toEqual(['Charlie hall', 'Bravo dock', 'Alpha gate']);
    expect(await names('?status=ONLINE')).toEqual(['Alpha gate', 'Charlie hall']);
    expect(await names(`?siteId=${w.siteB.id}`)).toEqual(['Charlie hall']);
    expect(await names('?q=GATE')).toEqual(['Alpha gate', 'Bravo dock']);
    expect(await names('?q=north')).toEqual(['Alpha gate']);
    expect(await names('?sort=status:asc')).toEqual(['Alpha gate', 'Charlie hall', 'Bravo dock']);

    const page = await admin.get('/api/v1/cameras?page=2&pageSize=2').expect(200);
    expect(page.body).toMatchObject({ meta: { page: 2, pageSize: 2, total: 3, totalPages: 2 } });
    expect((page.body as { data: unknown[] }).data).toHaveLength(1);

    for (const bad of ['?sort=host:asc', '?status=BROKEN', '?siteId=nope', '?pageSize=500']) {
      expect(errorOf(await admin.get(`/api/v1/cameras${bad}`).expect(400)).code, bad).toBe(
        'VALIDATION_ERROR',
      );
    }
  });

  it('rejects malformed input with 400 and stores nothing', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['scheme in host', { host: 'rtsp://192.168.1.5' }, 'host'],
      ['credentials in host', { host: 'admin:pw@192.168.1.5' }, 'host'],
      ['port in host', { host: '192.168.1.5:554' }, 'host'],
      ['path in host', { host: '192.168.1.5/stream' }, 'host'],
      ['whitespace in host', { host: '192.168.1.5 evil.example' }, 'host'],
      ['empty host', { host: '' }, 'host'],
      ['port 0', { port: 0 }, 'port'],
      ['port too large', { port: 65536 }, 'port'],
      ['port not an integer', { port: 554.5 }, 'port'],
      ['port as string', { port: '554' }, 'port'],
      ['path without slash', { rtspPath: 'Streaming/Channels/101' }, 'rtspPath'],
      ['path with whitespace', { rtspPath: '/a b' }, 'rtspPath'],
      ['path with CRLF', { rtspPath: '/a\r\nDESCRIBE rtsp://x' }, 'rtspPath'],
      ['path too long', { rtspPath: `/${'a'.repeat(512)}` }, 'rtspPath'],
      ['username too long', { username: 'u'.repeat(129) }, 'username'],
      ['password too long', { password: 'p'.repeat(129) }, 'password'],
      ['password with control characters', { password: 'a\u0000b' }, 'password'],
      ['bad transport', { transport: 'HTTP' }, 'transport'],
      ['bad type', { type: 'WEBCAM' }, 'type'],
      ['empty name', { name: '   ' }, 'name'],
      ['siteId not a uuid', { siteId: 'head-office' }, 'siteId'],
    ];
    for (const [label, override, path] of cases) {
      const response = await admin.post('/api/v1/cameras', validBody(w.siteA.id, override)).expect(400);
      expect(errorOf(response).code, label).toBe('VALIDATION_ERROR');
      expect(
        errorOf(response).details.map((detail) => detail.path),
        label,
      ).toContain(path);
    }
    // Strict bodies: unknown properties, missing required fields, client-chosen status.
    await admin.post('/api/v1/cameras', validBody(w.siteA.id, { streamPath: 'cam_mine' })).expect(400);
    await admin.post('/api/v1/cameras', validBody(w.siteA.id, { status: 'ONLINE' })).expect(400);
    await admin.post('/api/v1/cameras', { name: 'x', siteId: w.siteA.id }).expect(400);

    const id = (await createCameraWithSecret(w.org.organization.id, w.siteA.id)).id;
    await admin.patch(`/api/v1/cameras/${id}`, {}).expect(400);
    await admin.patch(`/api/v1/cameras/${id}`, { status: 'ONLINE' }).expect(400);
    await admin.patch(`/api/v1/cameras/${id}`, { rtspPath: 'no-slash' }).expect(400);
    await admin.patch(`/api/v1/cameras/${id}`, { organizationId: w.org.organization.id }).expect(400);
    await admin.get('/api/v1/cameras/not-a-uuid').expect(400);

    expect(await prisma.camera.count()).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: { startsWith: 'camera.' } } })).toBe(0);
  });

  it('unknown or foreign site in the body → 422; a site the caller cannot manage → 403', async () => {
    const other = await createOrganization();
    const foreignSite = await createSite(other.organization.id);
    const archived = await createSite(w.org.organization.id, { status: 'ARCHIVED' });

    for (const siteId of ['6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11', foreignSite.id, archived.id]) {
      const response = await admin.post('/api/v1/cameras', validBody(siteId)).expect(422);
      expect(errorOf(response)).toMatchObject({ code: 'UNPROCESSABLE', details: [{ path: 'siteId' }] });
    }

    const siteManager = await loginAs(w.siteManager);
    await siteManager.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201);
    expect(errorOf(await siteManager.post('/api/v1/cameras', validBody(w.siteB.id)).expect(403)).code).toBe(
      'FORBIDDEN',
    );
    expect(await prisma.camera.count()).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('SSRF allowlist through the API', () => {
  it('rejects every target when CAMERA_ALLOWED_CIDRS is empty (the default)', async () => {
    const w = await world();
    const admin = await loginAs(w.admin);
    for (const host of ['192.168.10.21', '10.0.0.5', '127.0.0.1', 'camera.corp.example']) {
      const response = await admin.post('/api/v1/cameras', validBody(w.siteA.id, { host })).expect(422);
      expect(errorOf(response), host).toMatchObject({
        code: 'UNPROCESSABLE',
        details: [{ path: 'host', code: 'TARGET_NOT_ALLOWED' }],
      });
    }
    expect(await prisma.camera.count()).toBe(0);
  });

  it('rejects blocked literals, alternative spellings and hostnames with blocked or mixed answers', async () => {
    const w = await world();
    const admin = await loginAs(w.admin);
    restore = allowPrivateTargets({
      'cam-01.corp.example': ['10.20.30.40'],
      'rebind.attacker.example': ['127.0.0.1'],
      'metadata.attacker.example': ['169.254.169.254'],
      'mixed.attacker.example': ['10.20.30.40', '127.0.0.1'],
      'mapped.attacker.example': ['::ffff:169.254.169.254'],
    });

    const blocked = [
      '127.0.0.1',
      '169.254.169.254',
      '169.254.10.10',
      '0.0.0.0',
      '8.8.8.8',
      '172.16.0.5',
      '::1',
      '[::1]',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '[::ffff:169.254.169.254]',
      '2130706433',
      '0x7f000001',
      '0x7f.0.0.1',
      '0177.0.0.1',
      '127.1',
      'rebind.attacker.example',
      'metadata.attacker.example',
      'mixed.attacker.example',
      'mapped.attacker.example',
      'does-not-resolve.corp.example',
    ];
    for (const host of blocked) {
      const response = await admin.post('/api/v1/cameras', validBody(w.siteA.id, { host }));
      expect(response.status, host).toBe(422);
      expect(errorOf(response), host).toMatchObject({
        code: 'UNPROCESSABLE',
        details: [{ path: 'host', code: 'TARGET_NOT_ALLOWED' }],
      });
      // The answer never says what the name resolved to.
      expect(JSON.stringify(response.body), host).not.toMatch(
        /127\.0\.0\.1|169\.254\.169\.254|10\.20\.30\.40/,
      );
    }
    expect(await prisma.camera.count()).toBe(0);

    // Allowed: a private literal, an IPv4-mapped private literal, a hostname resolving inside the list.
    for (const host of ['192.168.10.21', '::ffff:10.1.2.3', 'cam-01.corp.example', 'CAM-01.corp.example.']) {
      await admin.post('/api/v1/cameras', validBody(w.siteA.id, { host })).expect(201);
    }

    // The same rule guards PATCH.
    const id = (await prisma.camera.findFirstOrThrow({ where: { host: '192.168.10.21' } })).id;
    const patched = await admin
      .patch(`/api/v1/cameras/${id}`, { host: 'rebind.attacker.example' })
      .expect(422);
    expect(errorOf(patched).details[0]).toMatchObject({ path: 'host', code: 'TARGET_NOT_ALLOWED' });
    expect((await prisma.camera.findUniqueOrThrow({ where: { id } })).host).toBe('192.168.10.21');
  });

  it('hands the gateway the RESOLVED address, re-validates on every provision, and drops a path whose name re-points', async () => {
    const w = await world();
    const admin = await loginAs(w.admin);
    const hosts: Record<string, string[]> = { 'cam-01.corp.example': ['10.20.30.40'] };
    const { gateway } = withStreaming({ hosts });

    const id = (
      (
        await admin
          .post('/api/v1/cameras', validBody(w.siteA.id, { host: 'cam-01.corp.example' }))
          .expect(201)
      ).body as CameraBody
    ).data.id;
    await settle();

    const row = await prisma.camera.findUniqueOrThrow({ where: { id } });
    const pushed = gateway.paths.get(row.streamPath)!.input;
    expect(pushed.sourceUrl).toBe(
      'rtsp://viewer-account:S3cr3t-Camera-Pass%21@10.20.30.40:8554/Streaming/Channels/101',
    );
    expect(pushed.sourceUrl).not.toContain('corp.example');
    expect(pushed).toMatchObject({ onDemand: true, transport: 'tcp' });
    expect(row.status).toBe('ONLINE');

    // DNS rebinding: the name now points at loopback. The next (re)provision must refuse it and
    // must not leave the old path pulling.
    hosts['cam-01.corp.example'] = ['127.0.0.1'];
    await admin.patch(`/api/v1/cameras/${id}`, { status: 'PENDING' }).expect(200);
    await settle();

    expect(gateway.paths.has(row.streamPath)).toBe(false);
    expect([...gateway.paths.values()].some((path) => path.input.sourceUrl.includes('127.0.0.1'))).toBe(
      false,
    );
    const after = await prisma.camera.findUniqueOrThrow({ where: { id } });
    expect(after).toMatchObject({ status: 'ERROR', lastHealthStatus: 'ERROR' });
    const event = await prisma.cameraHealthEvent.findFirstOrThrow({
      where: { cameraId: id },
      orderBy: { checkedAt: 'desc' },
    });
    expect(event).toMatchObject({ status: 'ERROR', source: 'GATEWAY' });
    expect(event.details).toMatchObject({ code: 'TARGET_NOT_ALLOWED' });

    const test = await admin.post(`/api/v1/cameras/${id}/test-connection`).expect(200);
    expect((test.body as { data: Record<string, unknown> }).data).toMatchObject({
      ok: false,
      code: 'TARGET_NOT_ALLOWED',
      status: 'ERROR',
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('camera scope', () => {
  type Scene = World & { camA: Camera; camB: Camera; assignedCamB: Camera };

  async function scene(): Promise<Scene> {
    const w = await world();
    const orgId = w.org.organization.id;
    const camA = await createCameraWithSecret(orgId, w.siteA.id, { name: 'A1', status: 'ONLINE' });
    const camB = await createCameraWithSecret(orgId, w.siteB.id, { name: 'B1', status: 'ONLINE' });
    const assignedCamB = await createCameraWithSecret(orgId, w.siteB.id, { name: 'B2', status: 'ONLINE' });
    await prisma.cameraAssignment.create({
      data: { organizationId: orgId, cameraId: assignedCamB.id, userId: w.siteOperator.id },
    });
    return { ...w, camA, camB, assignedCamB };
  }

  type Listed = { id: string; name: string; canViewLive: boolean; canManage: boolean; connection?: unknown };
  const list = async (client: ApiClient) =>
    ((await client.get('/api/v1/cameras').expect(200)).body as { data: Listed[] }).data;

  it('matrix: who sees which camera, with which flags', async () => {
    const s = await scene();

    const admin = await list(await loginAs(s.admin));
    expect(admin.map((camera) => camera.name)).toEqual(['A1', 'B1', 'B2']);
    expect(
      admin.every((camera) => camera.canViewLive && camera.canManage && camera.connection !== undefined),
    ).toBe(true);

    const operator = await list(await loginAs(s.operator));
    expect(operator.map((camera) => camera.name)).toEqual(['A1', 'B1', 'B2']);
    expect(
      operator.every((camera) => camera.canViewLive && !camera.canManage && camera.connection === undefined),
    ).toBe(true);

    // Site-limited operator: own site + the explicitly assigned camera of the other site.
    const siteOperator = await list(await loginAs(s.siteOperator));
    expect(siteOperator.map((camera) => camera.name)).toEqual(['A1', 'B2']);
    expect(siteOperator.every((camera) => camera.canViewLive && !camera.canManage)).toBe(true);

    // Read-only auditor: sees everything, may neither watch nor manage.
    const auditor = await list(await loginAs(s.auditor));
    expect(auditor.map((camera) => camera.name)).toEqual(['A1', 'B1', 'B2']);
    expect(
      auditor.every((camera) => !camera.canViewLive && !camera.canManage && camera.connection === undefined),
    ).toBe(true);

    // Site-limited manager: manages (and sees the connection of) site A only.
    const siteManager = await list(await loginAs(s.siteManager));
    expect(siteManager).toMatchObject([{ name: 'A1', canManage: true, canViewLive: false }]);
    expect(siteManager[0]!.connection).toBeDefined();
  });

  it('no camera permission → 403 on every camera endpoint', async () => {
    const s = await scene();
    const employee = await loginAs(s.employee);
    const id = s.camA.id;
    const calls: Array<() => PromiseLike<{ status: number; body: unknown }>> = [
      () => employee.get('/api/v1/cameras'),
      () => employee.post('/api/v1/cameras', validBody(s.siteA.id)),
      () => employee.get(`/api/v1/cameras/${id}`),
      () => employee.patch(`/api/v1/cameras/${id}`, { name: 'x' }),
      () => employee.delete(`/api/v1/cameras/${id}`),
      () => employee.post(`/api/v1/cameras/${id}/test-connection`),
      () => employee.get(`/api/v1/cameras/${id}/health`),
      () => employee.get(`/api/v1/cameras/${id}/assignments`),
      () => employee.put(`/api/v1/cameras/${id}/assignments`, { userIds: [] }),
      () => employee.post(`/api/v1/cameras/${id}/stream-session`),
    ];
    for (const call of calls) {
      const response = await call();
      expect(response.status).toBe(403);
      expect(errorOf(response).code).toBe('FORBIDDEN');
    }
  });

  it('holding the permission is not enough: read-only and view-only users cannot manage', async () => {
    const s = await scene();
    for (const user of [s.operator, s.auditor]) {
      const client = await loginAs(user);
      await client.post('/api/v1/cameras', validBody(s.siteA.id)).expect(403);
      await client.patch(`/api/v1/cameras/${s.camA.id}`, { name: 'x' }).expect(403);
      await client.delete(`/api/v1/cameras/${s.camA.id}`).expect(403);
      await client.post(`/api/v1/cameras/${s.camA.id}/test-connection`).expect(403);
      await client.get(`/api/v1/cameras/${s.camA.id}/assignments`).expect(403);
      await client.put(`/api/v1/cameras/${s.camA.id}/assignments`, { userIds: [] }).expect(403);
    }
    // The auditor can read health but not start a stream.
    const auditor = await loginAs(s.auditor);
    await auditor.get(`/api/v1/cameras/${s.camA.id}/health`).expect(200);
    await auditor.post(`/api/v1/cameras/${s.camA.id}/stream-session`).expect(403);
  });

  it('out-of-scope cameras answer 404 — never 403 — for the site-limited operator and manager', async () => {
    const s = await scene();
    withStreaming(); // stream-session answers 503 before anything else while streaming is off
    const siteOperator = await loginAs(s.siteOperator);
    await siteOperator.get(`/api/v1/cameras/${s.camA.id}`).expect(200);
    await siteOperator.get(`/api/v1/cameras/${s.assignedCamB.id}`).expect(200);
    await siteOperator.get(`/api/v1/cameras/${s.assignedCamB.id}/health`).expect(200);
    for (const path of [`/api/v1/cameras/${s.camB.id}`, `/api/v1/cameras/${s.camB.id}/health`]) {
      expect(errorOf(await siteOperator.get(path).expect(404)).code).toBe('NOT_FOUND');
    }
    expect(
      errorOf(await siteOperator.post(`/api/v1/cameras/${s.camB.id}/stream-session`).expect(404)).code,
    ).toBe('NOT_FOUND');

    const siteManager = await loginAs(s.siteManager);
    await siteManager.patch(`/api/v1/cameras/${s.camA.id}`, { name: 'A1 renamed' }).expect(200);
    for (const target of [s.camB.id, s.assignedCamB.id]) {
      await siteManager.get(`/api/v1/cameras/${target}`).expect(404);
      await siteManager.patch(`/api/v1/cameras/${target}`, { name: 'x' }).expect(404);
      await siteManager.delete(`/api/v1/cameras/${target}`).expect(404);
      await siteManager.post(`/api/v1/cameras/${target}/test-connection`).expect(404);
      await siteManager.get(`/api/v1/cameras/${target}/assignments`).expect(404);
      await siteManager.put(`/api/v1/cameras/${target}/assignments`, { userIds: [] }).expect(404);
    }
    // …and it cannot move its camera into a site it does not manage.
    await siteManager.patch(`/api/v1/cameras/${s.camA.id}`, { siteId: s.siteB.id }).expect(403);
    expect((await prisma.camera.findUniqueOrThrow({ where: { id: s.camB.id } })).name).toBe('B1');
  });

  it('tenant isolation: another organization’s cameras do not exist, whatever the role', async () => {
    const s = await scene();
    withStreaming();
    const other = await createOrganization();
    const otherSite = await createSite(other.organization.id);
    const foreign = await createCameraWithSecret(other.organization.id, otherSite.id, { name: 'Foreign' });
    const foreignUser = await createUserWithRole(other, 'SECURITY_OPERATOR');

    const admin = await loginAs(s.admin);
    expect((await list(admin)).map((camera) => camera.name)).not.toContain('Foreign');
    const id = foreign.id;
    for (const response of [
      await admin.get(`/api/v1/cameras/${id}`),
      await admin.patch(`/api/v1/cameras/${id}`, { name: 'taken over' }),
      await admin.delete(`/api/v1/cameras/${id}`),
      await admin.post(`/api/v1/cameras/${id}/test-connection`),
      await admin.get(`/api/v1/cameras/${id}/health`),
      await admin.get(`/api/v1/cameras/${id}/assignments`),
      await admin.put(`/api/v1/cameras/${id}/assignments`, { userIds: [s.operator.id] }),
      await admin.post(`/api/v1/cameras/${id}/stream-session`),
    ]) {
      expect(response.status).toBe(404);
      expect(errorOf(response).code).toBe('NOT_FOUND');
    }
    // A foreign user cannot be assigned to one of ours.
    const cross = await admin
      .put(`/api/v1/cameras/${s.camA.id}/assignments`, { userIds: [foreignUser.id] })
      .expect(422);
    expect(errorOf(cross).details).toEqual([{ path: 'userIds.0', message: 'User not found' }]);

    const untouched = await prisma.camera.findUniqueOrThrow({ where: { id } });
    expect(untouched).toMatchObject({ name: 'Foreign', deletedAt: null });
    expect(await prisma.cameraAssignment.count({ where: { cameraId: id } })).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('assignments', () => {
  it('replaces the set, validates users, audits, and grants/removes visibility', async () => {
    const w = await world();
    const admin = await loginAs(w.admin);
    const camB = await createCameraWithSecret(w.org.organization.id, w.siteB.id, { name: 'B1' });
    const url = `/api/v1/cameras/${camB.id}/assignments`;

    expect(((await admin.get(url).expect(200)).body as { data: unknown[] }).data).toEqual([]);

    const first = await admin.put(url, { userIds: [w.siteOperator.id, w.auditor.id] }).expect(200);
    expect(
      (first.body as { data: Array<Record<string, string>> }).data.map((entry) => entry.userId).sort(),
    ).toEqual([w.siteOperator.id, w.auditor.id].sort());
    expect(Object.keys((first.body as { data: Array<Record<string, string>> }).data[0]!).sort()).toEqual([
      'email',
      'fullName',
      'userId',
    ]);
    const siteOperator = await loginAs(w.siteOperator);
    await siteOperator.get(`/api/v1/cameras/${camB.id}`).expect(200);

    const second = await admin.put(url, { userIds: [w.auditor.id] }).expect(200);
    expect((second.body as { data: Array<{ userId: string }> }).data.map((entry) => entry.userId)).toEqual([
      w.auditor.id,
    ]);
    await siteOperator.get(`/api/v1/cameras/${camB.id}`).expect(404);

    // Idempotent replace: no new audit row.
    await admin.put(url, { userIds: [w.auditor.id] }).expect(200);
    const rows = await auditRows(w.org.organization.id, 'camera.assignments_changed');
    expect(rows).toHaveLength(2);
    expect(rows[1]!.metadata).toMatchObject({
      before: { userIds: [w.siteOperator.id, w.auditor.id].sort() },
      after: { userIds: [w.auditor.id] },
    });

    const unknown = await admin
      .put(url, { userIds: [w.auditor.id, '6f1c1c9e-3b0a-4e58-9a51-2b8f4f0f9a11'] })
      .expect(422);
    expect(errorOf(unknown).details).toEqual([{ path: 'userIds.1', message: 'User not found' }]);
    await admin.put(url, { userIds: [w.auditor.id, w.auditor.id] }).expect(400);
    await admin.put(url, { userIds: 'everyone' }).expect(400);
    await admin.put(url, {}).expect(400);
    expect(await prisma.cameraAssignment.count({ where: { cameraId: camB.id } })).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('test-connection — every ConnectionTestResult code', () => {
  type TestResult = {
    ok: boolean;
    status: string;
    code: string;
    message: string;
    latencyMs: number | null;
    checkedAt: string;
  };
  const run = async (client: ApiClient, id: string) =>
    ((await client.post(`/api/v1/cameras/${id}/test-connection`).expect(200)).body as { data: TestResult })
      .data;

  // lastError strings are the ones MediaMTX reports; they contain the camera address on purpose.
  const cases: Array<[string, (gateway: FakeStreamingGateway) => void, Partial<TestResult>]> = [
    ['OK', () => undefined, { ok: true, status: 'ONLINE' }],
    [
      'UNSUPPORTED_CODEC',
      (gateway) => (gateway.behaviour = () => ({ kind: 'available', tracks: ['H265'] })),
      { ok: false, status: 'ERROR' },
    ],
    [
      'AUTH_FAILED',
      (gateway) =>
        (gateway.behaviour = () => ({ kind: 'error', lastError: 'bad status code: 401 (Unauthorized)' })),
      { ok: false, status: 'ERROR' },
    ],
    [
      'STREAM_NOT_FOUND',
      (gateway) =>
        (gateway.behaviour = () => ({ kind: 'error', lastError: 'bad status code: 404 (Not Found)' })),
      { ok: false, status: 'ERROR' },
    ],
    [
      'UNREACHABLE',
      (gateway) =>
        (gateway.behaviour = () => ({
          kind: 'error',
          lastError:
            'dial tcp 192.168.1.10:554: connectex: No connection could be made because the target machine actively refused it.',
        })),
      { ok: false, status: 'OFFLINE' },
    ],
    [
      'TIMEOUT',
      (gateway) =>
        (gateway.behaviour = () => ({ kind: 'error', lastError: 'dial tcp 192.168.1.10:554: i/o timeout' })),
      { ok: false, status: 'OFFLINE' },
    ],
    [
      'TIMEOUT',
      (gateway) => (gateway.behaviour = () => ({ kind: 'pending' })),
      { ok: false, status: 'OFFLINE' },
    ],
    [
      'UNKNOWN',
      (gateway) => (gateway.behaviour = () => ({ kind: 'error', lastError: 'EOF' })),
      { ok: false, status: 'ERROR' },
    ],
    ['GATEWAY_UNAVAILABLE', (gateway) => (gateway.down = true), { ok: false, status: 'ERROR' }],
  ];

  it.each(cases)('%s', async (code, arrange, expected) => {
    const w = await world();
    const { gateway } = withStreaming();
    const camera = await createCameraWithSecret(w.org.organization.id, w.siteA.id, { status: 'ONLINE' });
    arrange(gateway);

    const response = await (
      await loginAs(w.admin)
    )
      .post(`/api/v1/cameras/${camera.id}/test-connection`)
      .expect(200);
    const result = (response.body as { data: TestResult }).data;
    expect(Object.keys(result).sort()).toEqual(['checkedAt', 'code', 'latencyMs', 'message', 'ok', 'status']);
    expect(result).toMatchObject({ code, ...expected });
    expect(result.latencyMs === null || Number.isInteger(result.latencyMs)).toBe(true);
    if (code === 'OK') expect(result.latencyMs).not.toBeNull();

    // Never the gateway's own words: no address, no URL, no credentials.
    const serialized = JSON.stringify(response.body);
    for (const needle of [...secretNeedles(), '192.168.1.10', 'dial tcp', 'status code']) {
      expect(serialized, needle).not.toContain(needle);
    }

    // The probe used a temporary path with the camera's source and removed it again.
    if (code !== 'GATEWAY_UNAVAILABLE') {
      const [probePath] = gateway.callsOf('paths.replace');
      expect(probePath).toMatch(/^test_[0-9a-f]{32}$/);
      expect(gateway.callsOf('paths.delete')).toEqual([probePath]);
    }
    expect([...gateway.paths.keys()].filter((name) => name.startsWith('test_'))).toEqual([]);

    const row = await prisma.camera.findUniqueOrThrow({ where: { id: camera.id } });
    const events = await prisma.cameraHealthEvent.findMany({ where: { cameraId: camera.id } });
    if (code === 'GATEWAY_UNAVAILABLE') {
      // A gateway outage is not a camera fault.
      expect(row).toMatchObject({ status: 'ONLINE', lastHealthStatus: null });
      expect(events).toEqual([]);
    } else {
      expect(row).toMatchObject({ status: expected.status, lastHealthStatus: expected.status });
      expect(row.lastHealthCheckAt?.toISOString()).toBe(result.checkedAt);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ status: expected.status, source: 'MANUAL_TEST' });
      expect(events[0]!.details).toMatchObject({ code, message: result.message });
    }
    const [audit] = await auditRows(w.org.organization.id, 'camera.connection_tested');
    expect(audit!.metadata).toEqual({ code, status: expected.status });
  });

  it('warns about an audio track, tests a DISABLED camera without changing its status, sets lastOnlineAt', async () => {
    const w = await world();
    const { gateway } = withStreaming();
    gateway.behaviour = () => ({ kind: 'available', tracks: ['H264', 'G711'] });
    const admin = await loginAs(w.admin);
    const camera = await createCameraWithSecret(w.org.organization.id, w.siteA.id, { status: 'DISABLED' });

    const result = await run(admin, camera.id);
    expect(result).toMatchObject({ ok: true, code: 'OK', status: 'ONLINE' });
    expect(result.message).toMatch(/audio track/i);

    const row = await prisma.camera.findUniqueOrThrow({ where: { id: camera.id } });
    expect(row.status).toBe('DISABLED');
    expect(row.lastHealthStatus).toBe('ONLINE');
    expect(row.lastOnlineAt?.toISOString()).toBe(result.checkedAt);
  });

  it('the probe pulls the real source: resolved address, percent-encoded credentials, chosen transport', async () => {
    const w = await world();
    const { gateway } = withStreaming();
    const seen: string[] = [];
    gateway.behaviour = (sourceUrl, path) => {
      seen.push(`${path.transport} ${path.onDemand} ${sourceUrl}`);
      return { kind: 'available', tracks: ['VP8'] };
    };
    const camera = await createCameraWithSecret(
      w.org.organization.id,
      w.siteA.id,
      { host: '10.7.7.7', port: 8554, transport: 'UDP' },
      { path: '/cam/realmonitor?channel=1&subtype=0', username: 'ad min', password: 'p@ss:w/rd#1' },
    );
    expect((await run(await loginAs(w.admin), camera.id)).code).toBe('OK');
    expect(new Set(seen)).toEqual(
      new Set([
        'udp false rtsp://ad%20min:p%40ss%3Aw%2Frd%231@10.7.7.7:8554/cam/realmonitor?channel=1&subtype=0',
      ]),
    );
  });

  it('a camera without a usable secret reports UNKNOWN instead of failing', async () => {
    const w = await world();
    withStreaming();
    const camera = await createCamera(w.org.organization.id, w.siteA.id); // kernel factory: no secret row
    expect(await run(await loginAs(w.admin), camera.id)).toMatchObject({
      ok: false,
      code: 'UNKNOWN',
      status: 'ERROR',
    });
  });

  it('is rate-limited to 10 per minute per user', async () => {
    const w = await world();
    withStreaming();
    const camera = await createCameraWithSecret(w.org.organization.id, w.siteA.id);
    const admin = await loginAs(w.admin);
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await admin.post(`/api/v1/cameras/${camera.id}/test-connection`).expect(200);
    }
    const limited = await admin.post(`/api/v1/cameras/${camera.id}/test-connection`).expect(429);
    expect(errorOf(limited).code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeDefined();
    // Another user has their own budget.
    const second = await createUserWithRole(w.org, 'ADMIN');
    await (await loginAs(second)).post(`/api/v1/cameras/${camera.id}/test-connection`).expect(200);
  });

  it('a PATCH that changes the connection spends the same budget (it makes the gateway probe too); other edits never do', async () => {
    const w = await world();
    const { gateway } = withStreaming();
    const camera = await createCameraWithSecret(w.org.organization.id, w.siteA.id);
    const admin = await loginAs(w.admin);
    const url = `/api/v1/cameras/${camera.id}`;
    const probes = () =>
      gateway.callsOf('paths.replace').filter((name) => name.startsWith('test_')).length;

    // Renaming is not a probe: more than ten in a row are fine and use up nothing.
    for (let n = 0; n < 12; n += 1) await admin.patch(url, { name: `Renamed ${n}` }).expect(200);

    // Six explicit tests + four reconfigurations = the ten of this minute.
    for (let n = 0; n < 6; n += 1) await admin.post(`${url}/test-connection`).expect(200);
    for (let n = 0; n < 4; n += 1) {
      await admin.patch(url, { port: 8000 + n }).expect(200);
      await settle();
    }
    const probesAllowed = probes();

    const limited = await admin.patch(url, { port: 9000 }).expect(429);
    expect(errorOf(limited).code).toBe('RATE_LIMITED');
    expect(limited.headers['retry-after']).toBeDefined();
    await admin.patch(url, { transport: 'UDP' }).expect(429);
    await admin.patch(url, { name: 'Both at once', password: 'another-one' }).expect(429);
    await admin.post(`${url}/test-connection`).expect(429);
    await settle();
    // Nothing of the refused requests was applied or probed.
    expect(await prisma.camera.findUniqueOrThrow({ where: { id: camera.id } })).toMatchObject({
      port: 8003,
      transport: 'TCP',
      name: 'Renamed 11',
    });
    expect(probes()).toBe(probesAllowed);

    // Still possible while limited: metadata, disabling, enabling.
    await admin.patch(url, { location: 'Dock 4' }).expect(200);
    await admin.patch(url, { status: 'DISABLED' }).expect(200);
    await admin.patch(url, { status: 'PENDING' }).expect(200);
    // Another user has their own budget.
    const second = await loginAs(await createUserWithRole(w.org, 'ADMIN'));
    await second.patch(url, { port: 9001 }).expect(200);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('health endpoint', () => {
  it('returns the camera state and the last 20 events, newest first', async () => {
    const w = await world();
    const orgId = w.org.organization.id;
    const camera = await createCameraWithSecret(orgId, w.siteA.id, {
      status: 'OFFLINE',
      lastHealthStatus: 'OFFLINE',
      lastHealthCheckAt: new Date('2026-11-30T10:25:00.000Z'),
      lastOnlineAt: new Date('2026-11-30T09:00:00.000Z'),
    });
    const base = Date.parse('2026-11-30T10:00:00.000Z');
    await prisma.cameraHealthEvent.createMany({
      data: Array.from({ length: 25 }, (_unused, index) => ({
        organizationId: orgId,
        cameraId: camera.id,
        status: index % 2 === 0 ? ('ONLINE' as const) : ('OFFLINE' as const),
        source: index === 24 ? ('MANUAL_TEST' as const) : ('SCHEDULED' as const),
        checkedAt: new Date(base + index * 60_000),
        details:
          index === 23
            ? { unexpected: true }
            : {
                code: index % 2 === 0 ? 'OK' : 'TIMEOUT',
                message: 'm',
                ...(index % 2 === 0 ? { latencyMs: 120 } : {}),
              },
      })),
    });

    const response = await (await loginAs(w.auditor)).get(`/api/v1/cameras/${camera.id}/health`).expect(200);
    const health = (
      response.body as { data: { recent: Array<Record<string, unknown>> } & Record<string, unknown> }
    ).data;
    expect(health).toMatchObject({
      cameraId: camera.id,
      status: 'OFFLINE',
      lastHealthStatus: 'OFFLINE',
      lastHealthCheckAt: '2026-11-30T10:25:00.000Z',
      lastOnlineAt: '2026-11-30T09:00:00.000Z',
    });
    expect(health.recent).toHaveLength(20);
    expect(health.recent[0]).toMatchObject({
      status: 'ONLINE',
      source: 'MANUAL_TEST',
      checkedAt: new Date(base + 24 * 60_000).toISOString(),
      details: { code: 'OK', message: 'm', latencyMs: 120 },
    });
    expect(health.recent[1]).toMatchObject({ status: 'OFFLINE', details: null });
    expect(health.recent[19]).toMatchObject({ checkedAt: new Date(base + 5 * 60_000).toISOString() });
    expect(Object.keys(health.recent[0]!).sort()).toEqual(['checkedAt', 'details', 'id', 'source', 'status']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('lifecycle with a gateway', () => {
  it('PENDING → CONFIGURING → ONLINE after create; reconfigure re-pushes; disable/delete remove the path', async () => {
    const w = await world();
    const { gateway } = withStreaming();
    const emitted = vi.spyOn(realtime, 'emitToRoom');
    const admin = await loginAs(w.admin);

    const created = (await admin.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201))
      .body as CameraBody;
    expect(created.data.status).toBe('PENDING'); // provisioning never delays the response
    await settle();

    const row = await prisma.camera.findUniqueOrThrow({ where: { id: created.data.id } });
    expect(row.status).toBe('ONLINE');
    expect(row.lastOnlineAt).toBeInstanceOf(Date);
    expect(gateway.paths.get(row.streamPath)!.input).toEqual({
      name: row.streamPath,
      sourceUrl: 'rtsp://viewer-account:S3cr3t-Camera-Pass%21@192.168.10.21:8554/Streaming/Channels/101',
      transport: 'tcp',
      onDemand: true,
    });
    const rooms_ = [
      rooms.camerasAll(w.org.organization.id),
      rooms.camerasSite(w.org.organization.id, w.siteA.id),
    ];
    expect(emitted.mock.calls.filter(([, event]) => event === 'camera.status_changed')).toEqual([
      [rooms_, 'camera.status_changed', { cameraId: row.id, status: 'PENDING' }],
      [rooms_, 'camera.status_changed', { cameraId: row.id, status: 'CONFIGURING' }],
      [rooms_, 'camera.status_changed', { cameraId: row.id, status: 'ONLINE' }],
    ]);
    expect(emitted.mock.calls.filter(([, event]) => event === 'camera.health_changed')).toEqual([
      [
        rooms_,
        'camera.health_changed',
        { cameraId: row.id, lastHealthStatus: 'ONLINE', checkedAt: row.lastHealthCheckAt!.toISOString() },
      ],
    ]);

    // New password → the source changes → PENDING → pushed again with the new credentials.
    const patched = await admin.patch(`/api/v1/cameras/${row.id}`, { password: 'N3w/Pass' }).expect(200);
    expect((patched.body as CameraBody).data.status).toBe('PENDING');
    await settle();
    expect(gateway.paths.get(row.streamPath)!.input.sourceUrl).toBe(
      'rtsp://viewer-account:N3w%2FPass@192.168.10.21:8554/Streaming/Channels/101',
    );
    expect((await prisma.camera.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('ONLINE');

    // A metadata-only change does not touch the gateway.
    const pushesBefore = gateway.callsOf('paths.replace').length;
    await admin.patch(`/api/v1/cameras/${row.id}`, { name: 'Renamed' }).expect(200);
    await settle();
    expect(gateway.callsOf('paths.replace')).toHaveLength(pushesBefore);

    await admin.patch(`/api/v1/cameras/${row.id}`, { status: 'DISABLED' }).expect(200);
    await settle();
    expect(gateway.paths.has(row.streamPath)).toBe(false);

    await admin.patch(`/api/v1/cameras/${row.id}`, { status: 'PENDING' }).expect(200);
    await settle();
    expect(gateway.paths.has(row.streamPath)).toBe(true);

    await admin.delete(`/api/v1/cameras/${row.id}`).expect(204);
    await settle();
    expect(gateway.paths.size).toBe(0);
  });

  it('the stored login is never sent to another host: changing `host` needs the login again', async () => {
    const w = await world();
    const { gateway } = withStreaming();
    const pulled: URL[] = [];
    gateway.behaviour = (sourceUrl) => {
      pulled.push(new URL(sourceUrl));
      return { kind: 'available', tracks: ['H264'] };
    };
    // A site-scoped manager: may reconfigure the camera, was never able to read its password.
    const manager = await loginAs(w.siteManager);
    const id = ((await manager.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201)).body as CameraBody)
      .data.id;
    await settle();
    const url = `/api/v1/cameras/${id}`;
    const stored = () => prisma.cameraSecret.findUniqueOrThrow({ where: { cameraId: id } });
    const sealedBefore = (await stored()).encryptedConfig;
    const pushesBefore = gateway.callsOf('paths.replace').length;
    pulled.length = 0;

    // Host only → refused, and both fields are named so the form can ask for them.
    const refused = await manager.patch(url, { host: '10.66.6.6' }).expect(422);
    expect(errorOf(refused)).toMatchObject({
      code: 'UNPROCESSABLE',
      details: [{ path: 'username' }, { path: 'password' }],
    });
    // Half a login is not enough either: the stored half would still travel.
    const half = await manager.patch(url, { host: '10.66.6.6', password: 'guess' }).expect(422);
    expect(errorOf(half).details).toMatchObject([{ path: 'username' }]);
    expect(
      errorOf(await manager.patch(url, { host: '10.66.6.6', username: 'guess' }).expect(422)).details,
    ).toMatchObject([{ path: 'password' }]);
    await settle();
    // Nothing happened: same row, same secret, no push, no pull, nothing audited as an update.
    expect((await prisma.camera.findUniqueOrThrow({ where: { id } })).host).toBe('192.168.10.21');
    expect((await stored()).encryptedConfig).toBe(sealedBefore);
    expect(gateway.callsOf('paths.replace')).toHaveLength(pushesBefore);
    expect(pulled).toEqual([]);
    expect(await auditRows(w.org.organization.id, 'camera.updated')).toHaveLength(0);
    expect(JSON.stringify([refused.body, half.body])).not.toContain('S3cr3t');

    // The same device on another port or transport keeps its login (that is not a new target).
    await manager.patch(url, { port: 8555, transport: 'UDP' }).expect(200);
    await settle();
    expect(pulled.length).toBeGreaterThan(0);
    for (const source of pulled) {
      expect(`${source.hostname}:${source.port}`).toBe('192.168.10.21:8555');
      expect(source.username).toBe(DEFAULT_CAMERA_SECRET.username);
    }
    pulled.length = 0;

    // With a login in the request the host changes, and only that login goes to the new address.
    await manager.patch(url, { host: '10.66.6.6', username: 'new-user', password: 'new-pass' }).expect(200);
    await settle();
    expect(pulled.length).toBeGreaterThan(0);
    for (const source of pulled) {
      expect([source.hostname, source.username, source.password]).toEqual([
        '10.66.6.6',
        'new-user',
        'new-pass',
      ]);
    }
    expect(pulled.join(' ')).not.toContain('S3cr3t');
    expect(pulled.join(' ')).not.toContain(DEFAULT_CAMERA_SECRET.username);
    pulled.length = 0;

    // "This device has no login" is a complete answer too…
    await manager.patch(url, { host: '10.66.6.7', username: null, password: null }).expect(200);
    await settle();
    expect(pulled.map((source) => [source.hostname, source.username, source.password])).toContainEqual([
      '10.66.6.7',
      '',
      '',
    ]);
    expect(pulled.join(' ')).not.toContain('new-pass');
    // …and a camera without a stored login moves freely; sending the unchanged host is not a change.
    await manager.patch(url, { host: '10.66.6.8' }).expect(200);
    await manager.patch(url, { host: '10.66.6.8', name: 'Same place' }).expect(200);
    await settle();
    const audits = await auditRows(w.org.organization.id, 'camera.updated');
    expect(JSON.stringify(audits)).not.toMatch(/10\.66\.6\.|new-pass|new-user/);
  });

  it('a gateway outage never fails the request: the camera stays PENDING until it can be pushed', async () => {
    const w = await world();
    const { gateway } = withStreaming();
    gateway.down = true;
    const admin = await loginAs(w.admin);

    const created = (await admin.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201))
      .body as CameraBody;
    await settle();
    expect((await prisma.camera.findUniqueOrThrow({ where: { id: created.data.id } })).status).toBe(
      'PENDING',
    );
    await admin.patch(`/api/v1/cameras/${created.data.id}`, { status: 'DISABLED' }).expect(200);
    await admin.delete(`/api/v1/cameras/${created.data.id}`).expect(204);
    await settle();
    expect(await prisma.cameraHealthEvent.count()).toBe(0);
  });

  it('a camera whose first check fails ends in the matching status', async () => {
    const w = await world();
    const { gateway } = withStreaming();
    gateway.behaviour = () => ({ kind: 'error', lastError: 'bad status code: 401 (Unauthorized)' });
    const admin = await loginAs(w.admin);
    const id = ((await admin.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201)).body as CameraBody)
      .data.id;
    await settle();
    expect(await prisma.camera.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'ERROR',
      lastHealthStatus: 'ERROR',
      lastOnlineAt: null,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('secrets never leave the server', () => {
  it('no response, audit row, health event, realtime payload or log line contains the path, the credentials or an RTSP URL', async () => {
    const w = await world();
    const { gateway } = withStreaming();
    // The gateway "says" things that contain the camera address — like the real one does.
    gateway.behaviour = () => ({ kind: 'error', lastError: 'dial tcp 192.168.10.21:8554: i/o timeout' });

    const logged: unknown[][] = [];
    for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const) {
      vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => {
        logged.push(args);
      });
    }
    const toRooms = vi.spyOn(realtime, 'emitToRoom');
    const toUsers = vi.spyOn(realtime, 'emitToUser');

    const admin = await loginAs(w.admin);
    const operator = await loginAs(w.operator);
    const bodies: unknown[] = [];
    const keep = async (request: PromiseLike<{ body: unknown }>) => {
      const response = await request;
      bodies.push(response.body);
      return response;
    };

    const created = (await keep(admin.post('/api/v1/cameras', validBody(w.siteA.id)).expect(201)))
      .body as CameraBody;
    const id = created.data.id;
    await settle();
    await keep(admin.get('/api/v1/cameras').expect(200));
    await keep(admin.get(`/api/v1/cameras/${id}`).expect(200));
    await keep(operator.get('/api/v1/cameras').expect(200));
    await keep(operator.get(`/api/v1/cameras/${id}`).expect(200));
    await keep(
      admin
        .patch(`/api/v1/cameras/${id}`, {
          username: 'second-account',
          password: 'Second-Pass-77',
          rtspPath: '/h264/ch1/main',
        })
        .expect(200),
    );
    await settle();
    await keep(admin.post(`/api/v1/cameras/${id}/test-connection`).expect(200));
    await keep(admin.get(`/api/v1/cameras/${id}/health`).expect(200));
    await keep(operator.get(`/api/v1/cameras/${id}/health`).expect(200));
    await keep(admin.put(`/api/v1/cameras/${id}/assignments`, { userIds: [w.siteOperator.id] }).expect(200));
    await keep(admin.get(`/api/v1/cameras/${id}/assignments`).expect(200));
    gateway.behaviour = () => ({ kind: 'available', tracks: ['H264'] });
    await keep(operator.post(`/api/v1/cameras/${id}/stream-session`).expect(201));
    // Failure paths: a rejected push and an outage, both in the background.
    gateway.rejectUpserts = true;
    // (A host change without the login is refused — and that answer must not leak anything either.)
    await keep(admin.patch(`/api/v1/cameras/${id}`, { host: '192.168.10.22' }).expect(422));
    await keep(admin.patch(`/api/v1/cameras/${id}`, { port: 8556 }).expect(200));
    await settle();
    gateway.rejectUpserts = false;
    gateway.down = true;
    await keep(admin.patch(`/api/v1/cameras/${id}`, { password: 'Third-Pass-88' }).expect(200));
    await keep(admin.post(`/api/v1/cameras/${id}/test-connection`).expect(200));
    await settle();
    gateway.down = false;
    await keep(admin.patch(`/api/v1/cameras/${id}`, { status: 'DISABLED' }).expect(200));
    await admin.delete(`/api/v1/cameras/${id}`).expect(204);
    await settle();

    const needles = [
      ...secretNeedles(),
      'second-account',
      'Second-Pass-77',
      'Third-Pass-88',
      '/h264/ch1/main',
      'S3cr3t-Camera-Pass%21',
      'dial tcp',
    ];
    const serializeLogs = JSON.stringify(logged, (_key, value: unknown) =>
      value instanceof Error
        ? { name: value.name, message: value.message, stack: value.stack, cause: String(value.cause) }
        : value,
    );
    const surfaces: Record<string, string> = {
      responses: JSON.stringify(bodies),
      audit: JSON.stringify(await auditRows(w.org.organization.id)),
      healthEvents: JSON.stringify(await prisma.cameraHealthEvent.findMany()),
      realtime: JSON.stringify([...toRooms.mock.calls, ...toUsers.mock.calls]),
      logs: serializeLogs,
    };
    for (const [surface, text] of Object.entries(surfaces)) {
      for (const needle of needles)
        expect(text, `${surface} must not contain ${needle}`).not.toContain(needle);
    }
    // Something was actually exercised on each surface.
    expect(logged.length).toBeGreaterThan(0);
    expect(toRooms.mock.calls.length).toBeGreaterThan(0);
    expect(await prisma.cameraHealthEvent.count()).toBeGreaterThan(0);

    // Hosts are for managers only: nothing the operator received, and no audit row, has one.
    const operatorBodies = JSON.stringify(bodies.filter((_body, index) => [3, 4, 8, 11].includes(index)));
    for (const host of ['192.168.10.21', '192.168.10.22']) {
      expect(operatorBodies).not.toContain(host);
      expect(surfaces.audit).not.toContain(host);
      expect(surfaces.realtime).not.toContain(host);
      expect(surfaces.logs).not.toContain(host);
    }
    // The stream session answer carries the opaque path and token only.
    expect(JSON.stringify(bodies[11])).toContain(`${TEST_WHEP_BASE_URL}/cam_`);
  });

  it('list and detail queries never select camera_secrets content', async () => {
    const w = await world();
    restore = allowPrivateTargets();
    await createCameraWithSecret(w.org.organization.id, w.siteA.id);

    // The two repository functions that read camera_secrets content must stay untouched.
    const forGateway = vi.spyOn(repository, 'findForGateway');
    const secretRead = vi.spyOn(repository, 'findSecret');
    const admin = await loginAs(w.admin);
    const listed = await admin.get('/api/v1/cameras').expect(200);
    const camera = (listed.body as { data: Array<{ id: string }> }).data[0]!;
    const detail = await admin.get(`/api/v1/cameras/${camera.id}`).expect(200);

    const stored = await prisma.cameraSecret.findFirstOrThrow();
    const envelope = stored.encryptedConfig.slice(stored.encryptedConfig.indexOf('.') + 1);
    for (const body of [listed.body, detail.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toContain(envelope);
      expect(text).not.toContain('encryptedConfig');
      expect(text).not.toContain('keyVersion');
      expect(text).not.toContain('streamPath');
      expect(text).not.toMatch(/cam_[0-9a-f]{32}/);
    }
    expect(forGateway).not.toHaveBeenCalled();
    expect(secretRead).not.toHaveBeenCalled();

    // Sanity: the spies do see the calls of the code paths that need the secret.
    await admin.patch(`/api/v1/cameras/${camera.id}`, { password: 'changed-Pass-1' }).expect(200);
    expect(secretRead).toHaveBeenCalledTimes(1);
  });
});
