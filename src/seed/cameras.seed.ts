/**
 * Demo cameras for local development (never seeded in production — `runSeed` only reaches
 * `seedDevelopment` outside production).
 *
 * Three synthetic cameras that point at the local fake camera
 * (`scripts/streaming/start-fake-camera.ps1`, RTSP on 127.0.0.1:8554):
 *
 *   Lobby Entrance   Head Office   H.264 test pattern            → plays
 *   Loading Dock     Warehouse     VP8 test pattern              → plays
 *   Parking Gate     Head Office   nothing listens on that port  → UNREACHABLE / OFFLINE
 *
 * plus one explicit camera assignment (operator@demo.local → Lobby Entrance) so the assignments
 * editor has a row to show. The operator's site grant already covers that camera, so the
 * assignment does not widen what the operator can see.
 *
 * - Credentials and RTSP paths go through `sealCameraSecret` — the same encryption path the API
 *   uses — and nowhere else. The values are the throw-away fixtures of
 *   `docker/mediamtx/fake-camera.yml`, not secrets.
 * - Nothing here talks to the media gateway. Cameras are created `PENDING`; a running API with
 *   `STREAMING_ENABLED=true` and `CAMERA_ALLOWED_CIDRS` containing `127.0.0.1/32` provisions and
 *   health-checks them, otherwise they simply stay `PENDING`.
 * - Idempotent: a camera is matched by name inside the demo organization. An existing camera is
 *   left as it is (status, edits and health history survive a re-seed); only a missing secret or
 *   assignment is restored.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import type { Organization, PrismaClient } from '@prisma/client';
import type { sealCameraSecret } from '../modules/cameras/camera-secret';

type DemoCamera = {
  name: string;
  site: string;
  location: string;
  description: string;
  host: string;
  port: number;
  rtspPath: string;
  username: string;
  password: string;
  /** E-mail addresses of demo users to assign explicitly. */
  assign: readonly string[];
};

const FAKE_CAMERA_HOST = '127.0.0.1';
const FAKE_CAMERA_PORT = 8554;
// Read account of docker/mediamtx/fake-camera.yml (development fixture, not a secret).
const FAKE_CAMERA_USER = 'camuser';
const FAKE_CAMERA_PASSWORD = 'campass-dev';

export const DEMO_CAMERAS: readonly DemoCamera[] = [
  {
    name: 'Lobby Entrance',
    site: 'Head Office',
    location: 'Ground floor, main doors',
    description: 'Demo camera: H.264 test pattern from the local fake camera.',
    host: FAKE_CAMERA_HOST,
    port: FAKE_CAMERA_PORT,
    rtspPath: '/h264',
    username: FAKE_CAMERA_USER,
    password: FAKE_CAMERA_PASSWORD,
    assign: ['operator@demo.local'],
  },
  {
    name: 'Loading Dock',
    site: 'Warehouse',
    location: 'Bay 3',
    description: 'Demo camera: VP8 test pattern from the local fake camera.',
    host: FAKE_CAMERA_HOST,
    port: FAKE_CAMERA_PORT,
    rtspPath: '/vp8',
    username: FAKE_CAMERA_USER,
    password: FAKE_CAMERA_PASSWORD,
    assign: [],
  },
  {
    name: 'Parking Gate',
    site: 'Head Office',
    location: 'Car park barrier',
    description: 'Demo camera: deliberately unreachable (nothing listens on its port).',
    host: FAKE_CAMERA_HOST,
    port: 8555,
    rtspPath: '/h264',
    username: FAKE_CAMERA_USER,
    password: FAKE_CAMERA_PASSWORD,
    assign: [],
  },
];

type Log = (message: string) => void;

export async function seedDemoCameras(
  prisma: PrismaClient,
  organization: Pick<Organization, 'id'>,
  log: Log = () => undefined,
): Promise<void> {
  // Loaded lazily: sealing needs the encryption keys (and with them the whole API
  // configuration), which the rest of the seed does not.
  let seal: typeof sealCameraSecret;
  try {
    ({ sealCameraSecret: seal } = await import('../modules/cameras/camera-secret'));
  } catch {
    log('demo cameras skipped: the API configuration (encryption keys) is not available');
    return;
  }

  const sites = await prisma.site.findMany({
    where: { organizationId: organization.id },
    select: { id: true, name: true },
  });
  const siteIdByName = new Map(sites.map((site) => [site.name, site.id]));

  for (const demo of DEMO_CAMERAS) {
    const siteId = siteIdByName.get(demo.site);
    if (!siteId) {
      log(`camera: ${demo.name} skipped (site "${demo.site}" does not exist)`);
      continue;
    }

    let camera = await prisma.camera.findFirst({
      where: { organizationId: organization.id, name: demo.name, deletedAt: null },
      select: { id: true, secret: { select: { id: true } } },
    });
    const existed = camera !== null;
    if (!camera) {
      const id = randomUUID();
      camera = await prisma.camera.create({
        data: {
          id,
          organizationId: organization.id,
          siteId,
          name: demo.name,
          description: demo.description,
          location: demo.location,
          type: 'IP_CAMERA',
          status: 'PENDING',
          host: demo.host,
          port: demo.port,
          transport: 'TCP',
          streamPath: `cam_${randomBytes(16).toString('hex')}`,
        },
        select: { id: true, secret: { select: { id: true } } },
      });
    }
    if (!camera.secret) {
      const sealed = seal(camera.id, {
        path: demo.rtspPath,
        username: demo.username,
        password: demo.password,
      });
      await prisma.cameraSecret.upsert({
        where: { cameraId: camera.id },
        create: { cameraId: camera.id, ...sealed },
        update: sealed,
      });
    }

    for (const email of demo.assign) {
      const user = await prisma.user.findFirst({
        where: { organizationId: organization.id, email },
        select: { id: true },
      });
      if (!user) continue;
      await prisma.cameraAssignment.upsert({
        where: { cameraId_userId: { cameraId: camera.id, userId: user.id } },
        create: { organizationId: organization.id, cameraId: camera.id, userId: user.id },
        update: {},
      });
    }
    log(`camera: ${demo.name} @ ${demo.site}${existed ? ' (already present)' : ''}`);
  }
}
