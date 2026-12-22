import type { Site, User } from '@prisma/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimiters } from '../../src/common/middleware/rate-limit';
import type { GatewayPathInput } from '../../src/integrations/streaming/types';
import { loginAs } from '../helpers/api';
import { auditRows, truncateAllTables } from '../helpers/db';
import {
  createOrganization,
  createRole,
  createSite,
  createUser,
  createUserWithRole,
  type TestOrganization,
} from '../helpers/factories';
import {
  DEFAULT_CAMERA_SECRET,
  enableStreaming,
  settle,
  type StreamingTestSetup,
} from '../helpers/streaming';

/**
 * Independent security review (docs/ops/SECURITY-REVIEW.md) — camera credentials.
 *
 * The contract promises that a camera's RTSP path and credentials are write-only. This file
 * checks the one way they can still leave the system: being SENT somewhere they were never
 * meant for.
 *
 * Fixed findings (C-01, C-07) are ordinary regression tests. `finding(...)` tests assert the
 * SECURE behaviour for a finding that is still OPEN and are skipped by default; run them with
 * SECURITY_FINDINGS=1 to see them fail against the current source.
 */
const finding = process.env.SECURITY_FINDINGS === '1' ? it : it.skip;

const ORIGINAL_HOST = '192.168.10.21';
/** An address inside CAMERA_ALLOWED_CIDRS that is NOT the camera (e.g. the attacker's laptop). */
const OTHER_ALLOWED_HOST = '10.66.6.6';

type World = {
  org: TestOrganization;
  site: Site;
  admin: User;
  /** `cameras:manage` on one site only; never typed (and cannot read) the camera password. */
  siteManager: User;
  streaming: StreamingTestSetup;
  /** Every source URL handed to the gateway (camera paths and probe paths), in order. */
  pushed: string[];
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
  const streaming = enableStreaming();
  restore = streaming.restore;

  const pushed: string[] = [];
  const upsert = streaming.gateway.upsertPath.bind(streaming.gateway);
  streaming.gateway.upsertPath = async (input: GatewayPathInput) => {
    pushed.push(input.sourceUrl);
    await upsert(input);
  };

  const org = await createOrganization();
  const site = await createSite(org.organization.id);
  const managerRole = await createRole(org.organization.id, {
    permissions: ['cameras:read', 'cameras:manage'],
  });
  return {
    org,
    site,
    admin: await createUserWithRole(org, 'ADMIN'),
    siteManager: await createUser(org.organization.id, {
      grants: [{ roleId: managerRole.id, siteId: site.id }],
    }),
    streaming,
    pushed,
  };
}

async function registerCamera(w: World): Promise<string> {
  const admin = await loginAs(w.admin);
  const response = await admin
    .post('/api/v1/cameras', {
      name: 'Lobby entrance',
      siteId: w.site.id,
      host: ORIGINAL_HOST,
      port: 554,
      rtspPath: DEFAULT_CAMERA_SECRET.path,
      username: DEFAULT_CAMERA_SECRET.username,
      password: DEFAULT_CAMERA_SECRET.password,
    })
    .expect(201);
  await settle();
  return (response.body as { data: { id: string } }).data.id;
}

const to = (host: string) => (url: string) => new URL(url).hostname === host;

/** Connection probes the gateway was asked to run so far (temporary `test_…` paths). */
const probeCount = (w: World) =>
  w.streaming.gateway.calls.filter(
    (call) => call.operation === 'paths.replace' && call.name?.startsWith('test_'),
  ).length;

describe('camera credentials are only ever sent to the camera they were entered for', () => {
  it('control: after registration the gateway pulls the original host with the stored credentials', async () => {
    const w = await world();
    await registerCamera(w);

    expect(w.pushed.length).toBeGreaterThan(0);
    expect(w.pushed.every(to(ORIGINAL_HOST))).toBe(true);
    expect(new URL(w.pushed[0] ?? '').password).toBe(
      encodeURIComponent(DEFAULT_CAMERA_SECRET.password ?? '').replace('!', '%21'),
    );
  });

  it('control: a PATCH that supplies a new password sends only the NEW credentials to the new host', async () => {
    const w = await world();
    const cameraId = await registerCamera(w);
    w.pushed.length = 0;

    const manager = await loginAs(w.siteManager);
    await manager
      .patch(`/api/v1/cameras/${cameraId}`, {
        host: OTHER_ALLOWED_HOST,
        username: 'new-user',
        password: 'new-pass',
      })
      .expect(200);
    await settle();

    const toNewHost = w.pushed.filter(to(OTHER_ALLOWED_HOST));
    expect(toNewHost.length).toBeGreaterThan(0);
    for (const url of toNewHost) {
      expect(new URL(url).username).toBe('new-user');
      expect(new URL(url).password).toBe('new-pass');
    }
    expect(w.pushed.join('\n')).not.toContain('S3cr3t');
  });

  it('control: the stored password is not readable through the API by the manager who repoints the camera', async () => {
    const w = await world();
    const cameraId = await registerCamera(w);
    const manager = await loginAs(w.siteManager);

    const detail = await manager.get(`/api/v1/cameras/${cameraId}`).expect(200);
    const text = JSON.stringify(detail.body);
    expect(text).not.toContain('S3cr3t');
    expect(text).not.toContain(DEFAULT_CAMERA_SECRET.username);
    expect(text).not.toContain(DEFAULT_CAMERA_SECRET.path);
    expect(
      (detail.body as { data: { connection: { hasCredentials: boolean } } }).data.connection.hasCredentials,
    ).toBe(true);
  });

  // Fixed finding C-01 — kept as a regression test.
  it('C-01 changing only `host` must not replay the stored camera credentials to the new address', async () => {
    const w = await world();
    const cameraId = await registerCamera(w);
    w.pushed.length = 0;

    // A site-scoped camera manager who does not know the password repoints the camera at an
    // address they control inside the allowed camera networks, keeping the stored secret.
    const manager = await loginAs(w.siteManager);
    const response = await manager.patch(`/api/v1/cameras/${cameraId}`, { host: OTHER_ALLOWED_HOST });
    await settle();

    // Secure outcomes: the request is refused (credentials must be re-entered when the target
    // changes), or it is accepted but nothing with credentials is pulled from the new address.
    const replayed = w.pushed.filter(to(OTHER_ALLOWED_HOST)).filter((url) => new URL(url).password !== '');
    expect(
      { status: response.status, credentialedPullsToNewHost: replayed.length },
      'the gateway was told to authenticate to the attacker-chosen address with the stored camera password',
    ).toEqual({
      status: expect.toSatisfy((status: number) => status === 200 || status === 422),
      credentialedPullsToNewHost: 0,
    });

    // And the audit trail must show that the connection target changed.
    const audit = await auditRows(w.org.organization.id, 'camera.updated');
    expect(response.status === 422 || audit.length > 0).toBe(true);
  });

  // Fixed finding C-07 — kept as a regression test.
  it('C-07 connection probes triggered by reconfiguring a camera are rate-limited like test-connection', async () => {
    const w = await world();
    const cameraId = await registerCamera(w);
    const manager = await loginAs(w.siteManager);
    const probesBefore = probeCount(w);

    // `POST /cameras/:id/test-connection` allows 10 probes per minute per user. Changing the
    // port makes the gateway probe the new target just the same (the result is readable from
    // `GET /cameras/:id/health`), so it must not be an unlimited way to scan host:port pairs.
    const statuses: number[] = [];
    for (let port = 8000; port < 8030; port += 1) {
      const response = await manager.patch(`/api/v1/cameras/${cameraId}`, { port });
      statuses.push(response.status);
      await settle();
    }
    const probes = probeCount(w) - probesBefore;

    expect(
      { probes, limited: statuses.includes(429) },
      '30 different ports were probed within one minute by one user without any throttling',
    ).toEqual({ probes: expect.toSatisfy((count: number) => count <= 10), limited: true });
  });
});

describe('open findings: connection probes', () => {
  finding(
    'D-02 registering cameras is rate-limited like test-connection (no unthrottled host:port probing)',
    async () => {
      const w = await world();
      const manager = await loginAs(w.siteManager);
      const probesBefore = probeCount(w);

      // A new camera is provisioned and health-checked at once, i.e. the gateway connects to the
      // host:port of the request and `GET /cameras/:id/health` tells how that went — the same
      // probe C-07 throttles for PATCH, reachable through POST without any limit.
      const statuses: number[] = [];
      for (let port = 8000; port < 8030; port += 1) {
        const response = await manager.post('/api/v1/cameras', {
          name: `Probe ${port}`,
          siteId: w.site.id,
          host: OTHER_ALLOWED_HOST,
          port,
          rtspPath: DEFAULT_CAMERA_SECRET.path,
        });
        statuses.push(response.status);
        await settle();
      }
      const probes = probeCount(w) - probesBefore;

      expect(
        { probes, limited: statuses.includes(429) },
        '30 host:port pairs were probed within one minute by one user by registering cameras',
      ).toEqual({ probes: expect.toSatisfy((count: number) => count <= 10), limited: true });
    },
  );
});
