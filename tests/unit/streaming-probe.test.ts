import { describe, expect, it } from 'vitest';
import {
  classifySourceError,
  classifyTracks,
  probeSource,
} from '../../src/integrations/streaming/connection-probe';
import { FakeStreamingGateway } from '../helpers/streaming';

const SOURCE = { sourceUrl: 'rtsp://user:probe-secret@10.0.0.7:554/s', transport: 'tcp' as const };
const FAST = { deadlineMs: 250, pollIntervalMs: 5 };

describe('classifySourceError — gateway lastError → contract code', () => {
  // Strings captured from MediaMTX v1.21.4 on Windows (docs/STREAMING.md §7) plus the wording
  // Linux uses for the same dial failures.
  it.each([
    ['bad status code: 401 (Unauthorized)', 'AUTH_FAILED'],
    ['bad status code: 403 (Forbidden)', 'AUTH_FAILED'],
    ['bad status code: 404 (Not Found)', 'STREAM_NOT_FOUND'],
    ['bad status code: 400 (Bad Request)', 'STREAM_NOT_FOUND'],
    ['dial tcp 10.255.255.1:554: i/o timeout', 'TIMEOUT'],
    ['context deadline exceeded', 'TIMEOUT'],
    [
      'dial tcp 127.0.0.1:8555: connectex: No connection could be made because the target machine actively refused it.',
      'UNREACHABLE',
    ],
    ['dial tcp 10.0.0.9:554: connect: connection refused', 'UNREACHABLE'],
    ['dial tcp 10.0.0.9:554: connect: no route to host', 'UNREACHABLE'],
    ['dial tcp 10.0.0.9:554: connect: network is unreachable', 'UNREACHABLE'],
    ['dial tcp: lookup camera.invalid: no such host', 'UNREACHABLE'],
    ['EOF', 'UNKNOWN'],
    ['bad status code: 500 (Internal Server Error)', 'UNKNOWN'],
    ['bad status code: 4010 (weird)', 'UNKNOWN'],
    ['', 'UNKNOWN'],
  ])('%s → %s', (lastError, code) => {
    expect(classifySourceError(lastError)).toBe(code);
  });
});

describe('classifyTracks — supported codecs', () => {
  it.each([
    [['H264'], 'OK', false],
    [['VP8'], 'OK', false],
    [['H264', 'G711'], 'OK', true],
    [['H264', 'MPEG4Audio'], 'OK', true],
    [['Opus', 'h264'], 'OK', true],
    [['H265'], 'UNSUPPORTED_CODEC', false],
    [['VP9'], 'UNSUPPORTED_CODEC', false],
    [['AV1'], 'UNSUPPORTED_CODEC', false],
    [['MJPEG'], 'UNSUPPORTED_CODEC', false],
    [['G711'], 'UNSUPPORTED_CODEC', true],
    [[], 'UNSUPPORTED_CODEC', false],
  ])('%j → %s (audio: %s)', (codecs, code, hasAudio) => {
    expect(classifyTracks((codecs as string[]).map((codec) => ({ codec })))).toEqual({ code, hasAudio });
  });
});

describe('probeSource', () => {
  it('reports OK with a latency, used a non-on-demand test_ path and removed it', async () => {
    const gateway = new FakeStreamingGateway();
    const outcome = await probeSource(gateway, SOURCE, FAST);
    expect(outcome).toMatchObject({ code: 'OK', hasAudio: false });
    expect(outcome.latencyMs).toBeGreaterThanOrEqual(0);

    const [name] = gateway.callsOf('paths.replace');
    expect(name).toMatch(/^test_[0-9a-f]{32}$/);
    expect(gateway.callsOf('paths.delete')).toEqual([name]);
    expect(gateway.paths.size).toBe(0);
  });

  it('uses a fresh, unguessable path name for every probe', async () => {
    const gateway = new FakeStreamingGateway();
    await probeSource(gateway, SOURCE, FAST);
    await probeSource(gateway, SOURCE, FAST);
    const names = gateway.callsOf('paths.replace');
    expect(new Set(names).size).toBe(2);
  });

  it.each([
    [{ kind: 'available', tracks: ['H265'] } as const, 'UNSUPPORTED_CODEC'],
    [{ kind: 'error', lastError: 'bad status code: 401 (Unauthorized)' } as const, 'AUTH_FAILED'],
    [{ kind: 'error', lastError: 'bad status code: 404 (Not Found)' } as const, 'STREAM_NOT_FOUND'],
    [{ kind: 'error', lastError: 'dial tcp 10.0.0.7:554: i/o timeout' } as const, 'TIMEOUT'],
    [{ kind: 'error', lastError: 'dial tcp 10.0.0.7:554: connect: connection refused' } as const, 'UNREACHABLE'],
    [{ kind: 'error', lastError: 'EOF' } as const, 'UNKNOWN'],
    [{ kind: 'pending' } as const, 'TIMEOUT'],
  ])('maps %j to %s and always deletes the probe path', async (behaviour, code) => {
    const gateway = new FakeStreamingGateway();
    gateway.behaviour = () => behaviour;
    const outcome = await probeSource(gateway, SOURCE, FAST);
    expect(outcome.code).toBe(code);
    if (code !== 'UNSUPPORTED_CODEC') expect(outcome.latencyMs).toBeNull();
    expect(gateway.paths.size).toBe(0);
    expect(gateway.callsOf('paths.delete')).toHaveLength(1);
  });

  it('flags an audio track', async () => {
    const gateway = new FakeStreamingGateway();
    gateway.behaviour = () => ({ kind: 'available', tracks: ['H264', 'G711'] });
    expect(await probeSource(gateway, SOURCE, FAST)).toMatchObject({ code: 'OK', hasAudio: true });
  });

  it('is bounded by its deadline', async () => {
    const gateway = new FakeStreamingGateway();
    gateway.behaviour = () => ({ kind: 'pending' });
    const started = Date.now();
    expect((await probeSource(gateway, SOURCE, { deadlineMs: 120, pollIntervalMs: 10 })).code).toBe('TIMEOUT');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('reports GATEWAY_UNAVAILABLE when the gateway is down — and still tries to clean up', async () => {
    const gateway = new FakeStreamingGateway();
    gateway.down = true;
    expect(await probeSource(gateway, SOURCE, FAST)).toEqual({
      code: 'GATEWAY_UNAVAILABLE',
      latencyMs: null,
      hasAudio: false,
    });
    expect(gateway.callsOf('paths.delete')).toHaveLength(1);
  });

  it('reports GATEWAY_UNAVAILABLE when the gateway rejects the path, without leaking the source', async () => {
    const gateway = new FakeStreamingGateway();
    gateway.rejectUpserts = true;
    const outcome = await probeSource(gateway, SOURCE, FAST);
    expect(outcome.code).toBe('GATEWAY_UNAVAILABLE');
    expect(JSON.stringify(outcome)).not.toContain('probe-secret');
  });

  it('cleans up when the gateway dies in the middle of a probe', async () => {
    const gateway = new FakeStreamingGateway();
    gateway.behaviour = () => {
      gateway.down = true; // the first state poll succeeds, everything after fails
      return { kind: 'pending' };
    };
    expect((await probeSource(gateway, SOURCE, FAST)).code).toBe('GATEWAY_UNAVAILABLE');
    expect(gateway.callsOf('paths.delete')).toHaveLength(1);
  });
});
