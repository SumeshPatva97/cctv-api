import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GatewayError } from '../../src/integrations/streaming/errors';
import { MediaMtxGateway } from '../../src/integrations/streaming/mediamtx-gateway';

/**
 * The Control API client against an in-process HTTP server that answers like MediaMTX v1.21.4
 * (response bodies below are the ones captured in docs/STREAMING.md §5).
 */

type Recorded = { method: string; url: string; authorization: string | undefined; body: unknown };
type Handler = (req: Recorded, res: ServerResponse) => void | Promise<void>;

const USER = 'cctv-api';
const PASSWORD = 'control-password-for-tests';
const CAMERA_PASSWORD = 'Sup3r-S3cret-Camera-Pw';
const SOURCE_URL = `rtsp://admin:${CAMERA_PASSWORD}@10.0.0.7:554/Streaming/Channels/101`;

let server: Server;
let baseUrl: string;
let requests: Recorded[] = [];
let handler: Handler = (_req, res) => json(res, 404, { status: 'error', error: 'not found' });

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? (JSON.parse(text) as unknown) : undefined;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const recorded: Recorded = {
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        body: await readBody(req),
      };
      requests.push(recorded);
      await handler(recorded, res);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests = [];
  handler = (_req, res) => json(res, 404, { status: 'error', error: 'not found' });
});

const client = (overrides: Partial<ConstructorParameters<typeof MediaMtxGateway>[0]> = {}) =>
  new MediaMtxGateway({ baseUrl, username: USER, password: PASSWORD, timeoutMs: 1_000, ...overrides });

const expectedAuthorization = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;

async function failure(promise: Promise<unknown>): Promise<GatewayError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(GatewayError);
    return error as GatewayError;
  }
  throw new Error('expected the call to fail');
}

/** Everything of an error a logger could print. */
const dump = (error: Error) =>
  [error.message, error.stack ?? '', JSON.stringify(error), inspect(error, { depth: 6 }), String(error.cause)].join('\n');

describe('MediaMtxGateway — requests', () => {
  it('authenticates every call with HTTP Basic and reads /v3/info', async () => {
    handler = (_req, res) => json(res, 200, { version: 'v1.21.4', started: '2026-11-30T19:07:33.8001533+05:30' });
    expect(await client().info()).toEqual({ version: 'v1.21.4', startedAt: '2026-11-30T19:07:33.8001533+05:30' });
    expect(requests).toEqual([
      { method: 'GET', url: '/v3/info', authorization: expectedAuthorization, body: undefined },
    ]);
  });

  it('upserts a path with the complete body through /v3/config/paths/replace', async () => {
    handler = (_req, res) => json(res, 200, { status: 'ok' });
    const name = 'cam_0123456789abcdef0123456789abcdef';
    await client().upsertPath({ name, sourceUrl: SOURCE_URL, transport: 'tcp', onDemand: true });
    await client().upsertPath({ name: 'test_ab12', sourceUrl: SOURCE_URL, transport: 'udp', onDemand: false });
    expect(requests.map((request) => [request.method, request.url, request.body])).toEqual([
      ['POST', `/v3/config/paths/replace/${name}`, { source: SOURCE_URL, sourceOnDemand: true, rtspTransport: 'tcp' }],
      ['POST', '/v3/config/paths/replace/test_ab12', { source: SOURCE_URL, sourceOnDemand: false, rtspTransport: 'udp' }],
    ]);
    expect(requests.every((request) => request.authorization === expectedAuthorization)).toBe(true);
  });

  it('deletes a path; a path that is already gone is not an error', async () => {
    handler = (req, res) =>
      req.url.endsWith('/cam_gone')
        ? json(res, 404, { status: 'error', error: 'path not found' })
        : json(res, 200, { status: 'ok' });
    expect(await client().deletePath('cam_here')).toBe(true);
    expect(await client().deletePath('cam_gone')).toBe(false);
    expect(requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      'DELETE /v3/config/paths/delete/cam_here',
      'DELETE /v3/config/paths/delete/cam_gone',
    ]);
  });

  it('walks every page of the path list', async () => {
    const names = Array.from({ length: 250 }, (_unused, index) => `cam_${String(index).padStart(4, '0')}`);
    handler = (req, res) => {
      const url = new URL(req.url, baseUrl);
      const page = Number(url.searchParams.get('page'));
      const size = Number(url.searchParams.get('itemsPerPage'));
      json(res, 200, {
        itemCount: names.length,
        pageCount: Math.ceil(names.length / size),
        items: names.slice(page * size, (page + 1) * size).map((name) => ({ name, source: 'rtsp://<redacted>:<redacted>@h/p' })),
      });
    };
    expect(await client().listPathNames()).toEqual(names);
    expect(requests.map((request) => request.url)).toEqual([
      '/v3/config/paths/list?itemsPerPage=100&page=0',
      '/v3/config/paths/list?itemsPerPage=100&page=1',
      '/v3/config/paths/list?itemsPerPage=100&page=2',
    ]);
  });

  it('reads the runtime state of a path — `available` and `tracks2`, never `online`', async () => {
    handler = (req, res) => {
      if (req.url.endsWith('/cam_live')) {
        return json(res, 200, {
          name: 'cam_live',
          ready: true,
          available: true,
          online: true,
          source: { type: 'rtspSource', id: '' },
          tracks: ['H264'],
          tracks2: [
            { codec: 'H264', codecProps: { width: 640, height: 360, profile: 'Baseline', level: '2.2' } },
            { codec: 'G711', codecProps: { muLaw: false, sampleRate: 8000, channelCount: 1 } },
          ],
          readers: [{ type: 'webRTCSession', id: '5bbe7b3d-0040-4603-88f6-9c8a76ddae32' }],
        });
      }
      if (req.url.endsWith('/cam_idle')) {
        // What an idle or failing source looks like: online is true although nothing streams.
        return json(res, 200, { name: 'cam_idle', ready: false, available: false, online: true, tracks2: [], readers: [] });
      }
      return json(res, 404, { status: 'error', error: 'path not found' });
    };
    expect(await client().getPathState('cam_live')).toEqual({
      name: 'cam_live',
      available: true,
      tracks: [{ codec: 'H264' }, { codec: 'G711' }],
      readerCount: 1,
    });
    expect(await client().getPathState('cam_idle')).toEqual({
      name: 'cam_idle',
      available: false,
      tracks: [],
      readerCount: 0,
    });
    expect(await client().getPathState('cam_missing')).toBeNull();
  });

  it('reads the source state including lastError', async () => {
    handler = (req, res) => {
      if (req.url.endsWith('/test_err')) {
        return json(res, 200, {
          created: '2026-11-30T19:11:19.6886818+05:30',
          state: 'error',
          lastError: 'bad status code: 401 (Unauthorized)',
          type: 'rtspSource',
        });
      }
      if (req.url.endsWith('/test_idle')) return json(res, 200, { created: '', state: 'idle', lastError: '' });
      return json(res, 404, { status: 'error', error: 'path not found' });
    };
    expect(await client().getSourceState('test_err')).toEqual({
      state: 'error',
      lastError: 'bad status code: 401 (Unauthorized)',
      createdAt: '2026-11-30T19:11:19.6886818+05:30',
    });
    expect(await client().getSourceState('test_idle')).toEqual({ state: 'idle', lastError: '', createdAt: null });
    expect(await client().getSourceState('test_missing')).toBeNull();
    expect(requests[0]?.url).toBe('/v3/paths/static-sources/get/test_err');
  });

  it('lists WebRTC sessions and kicks one', async () => {
    const id = '541cffa2-394d-4590-bf4a-e9d213cbb209';
    handler = (req, res) => {
      if (req.url.startsWith('/v3/webrtc/sessions/list')) {
        return json(res, 200, {
          itemCount: 1,
          pageCount: 1,
          items: [
            {
              id,
              state: 'read',
              path: 'cam_00000000000000000000000000000001',
              query: 'sid=sess_abc123',
              user: '',
              expiresAt: '2026-11-30T13:45:27.517Z',
              peerConnectionEstablished: true,
            },
          ],
        });
      }
      if (req.url === `/v3/webrtc/sessions/kick/${id}`) return json(res, 200, { status: 'ok' });
      return json(res, 404, { status: 'error', error: 'session not found' });
    };
    expect(await client().listSessions()).toEqual([
      {
        id,
        path: 'cam_00000000000000000000000000000001',
        query: 'sid=sess_abc123',
        state: 'read',
        expiresAt: '2026-11-30T13:45:27.517Z',
      },
    ]);
    expect(await client().kickSession(id)).toBe(true);
    expect(await client().kickSession('00000000-0000-0000-0000-000000000000')).toBe(false);
    expect(requests.at(-2)).toMatchObject({ method: 'POST', url: `/v3/webrtc/sessions/kick/${id}` });
  });

  it('never puts an unvalidated name or id into a URL', async () => {
    for (const name of ['', 'cam/../../v3/config/global/patch', 'cam?x=1', 'cam#x', '~^.*$', 'cam name', 'a'.repeat(200)]) {
      expect((await failure(client().upsertPath({ name, sourceUrl: SOURCE_URL, transport: 'tcp', onDemand: true }))).kind).toBe('rejected');
      expect((await failure(client().deletePath(name))).kind).toBe('rejected');
      expect((await failure(client().getPathState(name))).kind).toBe('rejected');
      expect((await failure(client().getSourceState(name))).kind).toBe('rejected');
    }
    expect((await failure(client().kickSession('not-a-uuid'))).kind).toBe('rejected');
    expect((await failure(client().kickSession('../../config/paths/delete/cam_x'))).kind).toBe('rejected');
    expect(requests).toEqual([]);
  });
});

describe('MediaMtxGateway — failures never leak what the gateway said', () => {
  it('maps a rejected source to a fixed error although MediaMTX echoes the URL with the password', async () => {
    // Verbatim shape of the real answer (docs/STREAMING.md §5.2).
    handler = (_req, res) => json(res, 400, { status: 'error', error: `invalid source: '${SOURCE_URL}'` });
    const error = await failure(
      client().upsertPath({ name: 'cam_x', sourceUrl: SOURCE_URL, transport: 'tcp', onDemand: true }),
    );
    expect(error).toMatchObject({ kind: 'rejected', operation: 'paths.replace', status: 400 });
    expect(error.message).toBe('media gateway rejected the request (paths.replace, HTTP 400)');
    const printed = dump(error);
    expect(printed).not.toContain(CAMERA_PASSWORD);
    expect(printed).not.toContain('rtsp://');
    expect(printed).not.toContain('10.0.0.7');
    expect(error.cause).toBeUndefined();
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [400, 'rejected'],
    [500, 'unavailable'],
    [503, 'unavailable'],
    [418, 'protocol'],
  ])('HTTP %i → %s', async (status, kind) => {
    handler = (_req, res) => json(res, status, { status: 'error', error: `secret detail ${CAMERA_PASSWORD}` });
    const error = await failure(client().info());
    expect(error).toMatchObject({ kind, operation: 'info', status });
    expect(dump(error)).not.toContain(CAMERA_PASSWORD);
  });

  it('a 404 is an error for operations that do not expect one', async () => {
    expect((await failure(client().info())).kind).toBe('protocol');
    expect((await failure(client().listSessions())).kind).toBe('protocol');
    expect(
      (await failure(client().upsertPath({ name: 'cam_x', sourceUrl: SOURCE_URL, transport: 'tcp', onDemand: true })))
        .kind,
    ).toBe('protocol');
  });

  it('answers that are not the expected JSON are protocol errors', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>proxy login page</html>');
    };
    expect((await failure(client().info())).kind).toBe('protocol');
    handler = (_req, res) => json(res, 200, { unexpected: true });
    expect((await failure(client().info())).kind).toBe('protocol');
    expect((await failure(client().listPathNames())).kind).toBe('protocol');
  });

  it('a gateway that does not answer in time is "unavailable" (and the URL is not in the error)', async () => {
    handler = async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      json(res, 200, { status: 'ok' });
    };
    const started = Date.now();
    const error = await failure(
      client({ timeoutMs: 80 }).upsertPath({ name: 'cam_x', sourceUrl: SOURCE_URL, transport: 'tcp', onDemand: true }),
    );
    expect(Date.now() - started).toBeLessThan(350);
    expect(error).toMatchObject({ kind: 'unavailable', status: null });
    expect(dump(error)).not.toContain(CAMERA_PASSWORD);
  });

  it('a gateway that is not listening is "unavailable"', async () => {
    const error = await failure(client({ baseUrl: 'http://127.0.0.1:1' }).info());
    expect(error).toMatchObject({ kind: 'unavailable', operation: 'info', status: null });
    expect(error.message).toBe('media gateway is unreachable (info)');
  });

  it('does not follow redirects', async () => {
    handler = (_req, res) => {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/elsewhere' });
      res.end();
    };
    expect((await failure(client().info())).kind).toBe('unavailable');
  });
});
