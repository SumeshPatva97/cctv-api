import { randomBytes, randomUUID } from 'node:crypto';
import type { Camera, Prisma } from '@prisma/client';
import { prisma } from '../../src/common/db/prisma';
import { settleBackground } from '../../src/integrations/streaming/background';
import { GatewayError } from '../../src/integrations/streaming/errors';
import {
  CONTROL_USERNAME,
  HOOK_USERNAME,
  deriveControlPassword,
  overrideStreaming,
} from '../../src/integrations/streaming/runtime';
import {
  createTargetPolicy,
  type HostResolver,
  type TargetPolicy,
} from '../../src/integrations/streaming/target-policy';
import type {
  GatewayInfo,
  GatewayPathInput,
  GatewayPathState,
  GatewaySession,
  GatewaySourceState,
  StreamingGateway,
} from '../../src/integrations/streaming/types';
import { resetReconcilerState } from '../../src/modules/cameras/camera-provisioning';
import { sealCameraSecret, type CameraSecretConfig } from '../../src/modules/cameras/camera-secret';

/**
 * Test doubles and factories of the camera/streaming work stream (kept apart from the shared
 * tests/helpers/factories.ts on purpose).
 */

export const TEST_HOOK_SECRET = 'test-hook-secret-0123456789abcdef0123456789';
export const TEST_WHEP_BASE_URL = 'https://stream.test.local';

/** What the fake gateway should report for a source URL. */
export type SourceBehaviour =
  | { kind: 'available'; tracks: readonly string[] }
  | { kind: 'error'; lastError: string }
  /** Stays "running" forever (a host that swallows packets). */
  | { kind: 'pending' };

type FakePath = { input: GatewayPathInput; createdAt: Date };

/**
 * In-memory `StreamingGateway`. Records every call (`calls`), keeps the pushed paths including
 * their SECRET source URLs (`paths`) so tests can assert what would reach MediaMTX, and can be
 * switched off (`down`) or "restarted" (`restart()` — paths are memory-only in the real one too).
 */
export class FakeStreamingGateway implements StreamingGateway {
  readonly paths = new Map<string, FakePath>();
  readonly calls: Array<{ operation: string; name?: string }> = [];
  sessions: GatewaySession[] = [];
  down = false;
  /** Reject path pushes the way MediaMTX rejects an invalid source. */
  rejectUpserts = false;
  startedAt = '2026-11-30T10:00:00.000Z';
  /** Default: every source is a healthy H.264 camera. */
  behaviour: (sourceUrl: string, path: GatewayPathInput) => SourceBehaviour | Promise<SourceBehaviour> = () => ({
    kind: 'available',
    tracks: ['H264'],
  });

  private enter(operation: string, name?: string): void {
    this.calls.push({ operation, ...(name === undefined ? {} : { name }) });
    if (this.down) throw new GatewayError('unavailable', operation);
  }

  callsOf(operation: string): string[] {
    return this.calls.filter((call) => call.operation === operation).map((call) => call.name ?? '');
  }

  /** Paths lost, new start time — exactly what a MediaMTX restart looks like to the API. */
  restart(): void {
    this.paths.clear();
    this.sessions = [];
    this.startedAt = new Date(Date.parse(this.startedAt) + 60_000).toISOString();
  }

  addViewer(path: string, query: string, id: string = randomUUID()): GatewaySession {
    const session: GatewaySession = { id, path, query, state: 'read', expiresAt: null };
    this.sessions.push(session);
    return session;
  }

  async info(): Promise<GatewayInfo> {
    this.enter('info');
    return { version: 'v1.21.4-fake', startedAt: this.startedAt };
  }

  async upsertPath(input: GatewayPathInput): Promise<void> {
    this.enter('paths.replace', input.name);
    if (this.rejectUpserts) throw new GatewayError('rejected', 'paths.replace', 400);
    const existing = this.paths.get(input.name);
    const sourceChanged = existing !== undefined && existing.input.sourceUrl !== input.sourceUrl;
    // A changed source drops the viewers of that path (verified behaviour of the real gateway).
    if (sourceChanged) this.sessions = this.sessions.filter((session) => session.path !== input.name);
    this.paths.set(input.name, { input, createdAt: existing?.createdAt ?? new Date() });
  }

  async deletePath(name: string): Promise<boolean> {
    this.enter('paths.delete', name);
    this.sessions = this.sessions.filter((session) => session.path !== name);
    return this.paths.delete(name);
  }

  async listPathNames(): Promise<string[]> {
    this.enter('paths.list');
    return [...this.paths.keys()];
  }

  async getPathState(name: string): Promise<GatewayPathState | null> {
    this.enter('paths.get', name);
    const path = this.paths.get(name);
    if (!path) return null;
    const readerCount = this.sessions.filter((session) => session.path === name).length;
    // An on-demand path only streams while somebody reads it.
    if (path.input.onDemand && readerCount === 0)
      return { name, available: false, tracks: [], readerCount: 0 };
    const behaviour = await this.behaviour(path.input.sourceUrl, path.input);
    return behaviour.kind === 'available'
      ? { name, available: true, tracks: behaviour.tracks.map((codec) => ({ codec })), readerCount }
      : { name, available: false, tracks: [], readerCount };
  }

  async getSourceState(name: string): Promise<GatewaySourceState | null> {
    this.enter('sources.get', name);
    const path = this.paths.get(name);
    if (!path) return null;
    const createdAt = path.createdAt.toISOString();
    if (path.input.onDemand && !this.sessions.some((session) => session.path === name))
      return { state: 'idle', lastError: '', createdAt };
    const behaviour = await this.behaviour(path.input.sourceUrl, path.input);
    return behaviour.kind === 'error'
      ? { state: 'error', lastError: behaviour.lastError, createdAt }
      : { state: 'running', lastError: '', createdAt };
  }

  async listSessions(): Promise<GatewaySession[]> {
    this.enter('sessions.list');
    return [...this.sessions];
  }

  async kickSession(id: string): Promise<boolean> {
    this.enter('sessions.kick', id);
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((session) => session.id !== id);
    return this.sessions.length < before;
  }
}

/** Resolver backed by a fixed table; unknown names fail like NXDOMAIN. */
export function fakeResolver(table: Record<string, string[]>): HostResolver {
  return async (hostname) => {
    const answers = table[hostname];
    if (!answers) throw new Error('ENOTFOUND');
    return answers.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}

export type StreamingTestSetup = {
  gateway: FakeStreamingGateway;
  targetPolicy: TargetPolicy;
  /** Puts the configuration-derived runtime back. Call in afterEach. */
  restore: () => void;
};

/**
 * Switches streaming ON for a test (the test environment runs with STREAMING_ENABLED=false and
 * an empty allowlist) with a fake gateway, a private-network allowlist and fast probe timings.
 */
export function enableStreaming(
  options: {
    gateway?: FakeStreamingGateway;
    allowedCidrs?: string[];
    hosts?: Record<string, string[]>;
    sessionTtlSeconds?: number;
  } = {},
): StreamingTestSetup {
  const gateway = options.gateway ?? new FakeStreamingGateway();
  const targetPolicy = createTargetPolicy({
    allowedCidrs: options.allowedCidrs ?? ['192.168.0.0/16', '10.0.0.0/8'],
    resolver: fakeResolver(options.hosts ?? {}),
  });
  resetReconcilerState();
  const restore = overrideStreaming({
    enabled: true,
    gateway,
    targetPolicy,
    whepBaseUrl: TEST_WHEP_BASE_URL,
    sessionTtlSeconds: options.sessionTtlSeconds ?? 300,
    iceServers: [],
    hookSecret: TEST_HOOK_SECRET,
    controlPassword: deriveControlPassword(TEST_HOOK_SECRET),
    probe: { deadlineMs: 400, pollIntervalMs: 5 },
  });
  return {
    gateway,
    targetPolicy,
    restore: () => {
      restore();
      resetReconcilerState();
    },
  };
}

/** Streaming stays disabled, but camera targets in private networks pass the SSRF policy. */
export function allowPrivateTargets(hosts: Record<string, string[]> = {}): () => void {
  return overrideStreaming({
    targetPolicy: createTargetPolicy({
      allowedCidrs: ['192.168.0.0/16', '10.0.0.0/8'],
      resolver: fakeResolver(hosts),
    }),
  });
}

export const basicAuth = (user: string, password: string) =>
  `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
export const hookAuth = () => basicAuth(HOOK_USERNAME, TEST_HOOK_SECRET);
export const controlCredentials = () => ({
  user: CONTROL_USERNAME,
  password: deriveControlPassword(TEST_HOOK_SECRET),
});

export const DEFAULT_CAMERA_SECRET: CameraSecretConfig = {
  path: '/Streaming/Channels/101',
  username: 'viewer-account',
  password: 'S3cr3t-Camera-Pass!',
};

/** A camera row plus its encrypted secret — what `POST /cameras` leaves behind. */
export async function createCameraWithSecret(
  organizationId: string,
  siteId: string,
  overrides: Partial<Prisma.CameraUncheckedCreateInput> = {},
  secret: CameraSecretConfig = DEFAULT_CAMERA_SECRET,
): Promise<Camera> {
  const id = randomUUID();
  return prisma.camera.create({
    data: {
      id,
      organizationId,
      siteId,
      name: `Camera ${randomBytes(3).toString('hex')}`,
      host: '192.168.1.10',
      streamPath: `cam_${randomBytes(16).toString('hex')}`,
      secret: { create: sealCameraSecret(id, secret) },
      ...overrides,
    },
  });
}

/** Waits for provisioning / kicks started by the last request. */
export const settle = settleBackground;

/** Every string that must never appear in a response, an audit row, a log line or an event. */
export function secretNeedles(secret: CameraSecretConfig = DEFAULT_CAMERA_SECRET): string[] {
  return [secret.password, secret.username, secret.path, 'rtsp://'].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
}
