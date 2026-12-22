import { describe, expect, it } from 'vitest';
import { DEMO_PASSWORD, runSeed } from '../../prisma/seed';
import { openCameraSecret } from '../../src/modules/cameras/camera-secret';
import { DEMO_CAMERAS } from '../../src/seed/cameras.seed';
import { ApiClient } from '../helpers/api';
import { prisma } from '../helpers/db';

/**
 * The demo camera seed (src/seed/cameras.seed.ts): three synthetic cameras that point at the
 * local fake camera, credentials only through the API's own encryption path, one explicit
 * assignment — and none of it in production. The media gateway is not involved (streaming is
 * disabled in the test environment), so this also proves the seed does not need it.
 */

const DEV_ENV = { NODE_ENV: 'development', SEED_ATTENDANCE_DAYS: '0' } as NodeJS.ProcessEnv;

const cameraRows = () =>
  prisma.camera.findMany({
    include: { site: true, secret: true, assignments: { include: { user: true } } },
    orderBy: { name: 'asc' },
  });

describe('demo camera seed — development', () => {
  it('creates three cameras across the two sites with sealed credentials and one assignment', async () => {
    await runSeed(prisma, DEV_ENV);

    const cameras = await cameraRows();
    expect(cameras.map((camera) => [camera.name, camera.site.name, camera.host, camera.port])).toEqual([
      ['Loading Dock', 'Warehouse', '127.0.0.1', 8554],
      ['Lobby Entrance', 'Head Office', '127.0.0.1', 8554],
      ['Parking Gate', 'Head Office', '127.0.0.1', 8555],
    ]);

    for (const camera of cameras) {
      expect(camera).toMatchObject({
        status: 'PENDING',
        type: 'IP_CAMERA',
        transport: 'TCP',
        deletedAt: null,
      });
      expect(camera.streamPath).toMatch(/^cam_[0-9a-f]{32}$/);

      // Stored only as ciphertext, and it opens with the API's own code (AAD = this camera).
      const stored = camera.secret!;
      expect(stored.encryptedConfig.startsWith('c1.')).toBe(true);
      expect(stored.encryptedConfig).not.toMatch(/camuser|campass|h264|vp8|rtsp/i);
      const demo = DEMO_CAMERAS.find((candidate) => candidate.name === camera.name)!;
      expect(openCameraSecret(camera.id, stored)).toEqual({
        path: demo.rtspPath,
        username: demo.username,
        password: demo.password,
      });
      const other = cameras.find((candidate) => candidate.id !== camera.id)!;
      expect(() => openCameraSecret(other.id, stored)).toThrow();
    }
    // Nothing secret in any plain column.
    expect(JSON.stringify(cameras.map(({ secret: _secret, ...plain }) => plain))).not.toMatch(
      /campass|camuser|\/h264|\/vp8/,
    );
    expect(new Set(cameras.map((camera) => camera.streamPath)).size).toBe(3);

    const assignments = cameras.flatMap((camera) =>
      camera.assignments.map((assignment) => [camera.name, assignment.user.email]),
    );
    expect(assignments).toEqual([['Lobby Entrance', 'operator@demo.local']]);
  });

  it('is idempotent: a second run keeps ids, stream paths, secrets and later edits', async () => {
    await runSeed(prisma, DEV_ENV);
    const first = await cameraRows();
    const lobby = first.find((camera) => camera.name === 'Lobby Entrance')!;
    await prisma.camera.update({ where: { id: lobby.id }, data: { status: 'DISABLED', location: 'Moved' } });

    await runSeed(prisma, DEV_ENV);
    const second = await cameraRows();
    expect(second).toHaveLength(3);
    expect(second.map((camera) => [camera.id, camera.streamPath, camera.secret?.encryptedConfig])).toEqual(
      first.map((camera) => [camera.id, camera.streamPath, camera.secret?.encryptedConfig]),
    );
    expect(second.find((camera) => camera.id === lobby.id)).toMatchObject({
      status: 'DISABLED',
      location: 'Moved',
    });
    expect(await prisma.cameraAssignment.count()).toBe(1);
  });

  it('restores a missing secret, and re-creates a camera that was deleted', async () => {
    await runSeed(prisma, DEV_ENV);
    const [dock, lobby] = await cameraRows();
    await prisma.cameraSecret.delete({ where: { cameraId: dock!.id } });
    await prisma.camera.update({ where: { id: lobby!.id }, data: { deletedAt: new Date() } });

    await runSeed(prisma, DEV_ENV);
    const live = (await cameraRows()).filter((camera) => camera.deletedAt === null);
    expect(live.map((camera) => camera.name)).toEqual(['Loading Dock', 'Lobby Entrance', 'Parking Gate']);
    const restored = live.find((camera) => camera.id === dock!.id)!;
    expect(openCameraSecret(restored.id, restored.secret)).toMatchObject({
      path: '/vp8',
      username: 'camuser',
    });
    const recreated = live.find((camera) => camera.name === 'Lobby Entrance')!;
    expect(recreated.id).not.toBe(lobby!.id);
    expect(recreated.assignments.map((assignment) => assignment.user.email)).toEqual(['operator@demo.local']);
  });

  it('through the API: admin sees all three, the operator only Head Office, and no secret is returned', async () => {
    await runSeed(prisma, DEV_ENV);

    const admin = new ApiClient();
    expect((await admin.login('admin@demo.local', DEMO_PASSWORD)).status).toBe(200);
    const all = await admin.get('/api/v1/cameras?sort=name:asc');
    expect(all.status).toBe(200);
    expect(all.body.data.map((camera: { name: string }) => camera.name)).toEqual([
      'Loading Dock',
      'Lobby Entrance',
      'Parking Gate',
    ]);
    expect(all.body.data[0].connection).toEqual({
      host: '127.0.0.1',
      port: 8554,
      transport: 'TCP',
      hasCredentials: true,
    });
    expect(all.text).not.toMatch(/campass|camuser|rtspPath|\/h264|\/vp8|cam_[0-9a-f]{32}/);

    const operator = new ApiClient();
    expect((await operator.login('operator@demo.local', DEMO_PASSWORD)).status).toBe(200);
    const visible = await operator.get('/api/v1/cameras?sort=name:asc');
    expect(visible.body.data.map((camera: { name: string }) => camera.name)).toEqual([
      'Lobby Entrance',
      'Parking Gate',
    ]);
    const dock = all.body.data[0] as { id: string };
    expect((await operator.get(`/api/v1/cameras/${dock.id}`)).status).toBe(404);

    const employee = new ApiClient();
    expect((await employee.login('employee@demo.local', DEMO_PASSWORD)).status).toBe(200);
    expect((await employee.get('/api/v1/cameras')).status).toBe(403);
  });
});

describe('demo camera seed — production', () => {
  it('the production bootstrap seeds no camera', async () => {
    await runSeed(prisma, {
      NODE_ENV: 'production',
      ALLOW_PRODUCTION_SEED: 'bootstrap',
      BOOTSTRAP_ADMIN_EMAIL: 'root@example.com',
      BOOTSTRAP_ADMIN_PASSWORD: 'A-Real-Bootstrap-Secret-9',
      BOOTSTRAP_ORGANIZATION_NAME: 'Example Org',
    } as NodeJS.ProcessEnv);
    expect(await prisma.camera.count()).toBe(0);
    expect(await prisma.cameraSecret.count()).toBe(0);
    expect(await prisma.cameraAssignment.count()).toBe(0);
  });
});
