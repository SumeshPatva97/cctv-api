import { GatewayError } from './errors';
import type {
  GatewayInfo,
  GatewayPathInput,
  GatewayPathState,
  GatewaySession,
  GatewaySourceState,
  StreamingGateway,
} from './types';

/**
 * MediaMTX v1.21.4 Control API client (docs/STREAMING.md §5).
 *
 * - Every call has a timeout and authenticates with HTTP Basic. The gateway forwards those
 *   credentials to our own auth hook (`action: "api"`), which is what actually validates them.
 * - Error bodies are never read into errors or logs: MediaMTX echoes a rejected `source` URL
 *   including the camera password. Failures surface as a GatewayError with a fixed message.
 * - Names and ids are validated before they are put into a URL.
 */

export type MediaMtxGatewayOptions = {
  /** e.g. http://127.0.0.1:9997 */
  baseUrl: string;
  username: string;
  password: string;
  /** Per-request timeout. A refused credential alone costs ~2–3 s (gateway-side pause). */
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

const PATH_NAME = /^[A-Za-z0-9_]{1,128}$/;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 100;
const MAX_PAGES = 1_000;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;
const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

export class MediaMtxGateway implements StreamingGateway {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: MediaMtxGatewayOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.authorization = `Basic ${Buffer.from(`${options.username}:${options.password}`, 'utf8').toString('base64')}`;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /**
   * One Control API call. Returns the parsed JSON body of a 2xx answer, or `null` for a 404
   * when the operation tolerates it. Everything else throws a GatewayError.
   */
  private async call(
    operation: string,
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    options: { body?: Json; notFoundIsNull?: boolean } = {},
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: this.authorization,
          ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch {
      // Deliberately no `cause`: nothing about the request may travel with the error.
      throw new GatewayError('unavailable', operation);
    }

    if (!response.ok) {
      // Discard the body unread — it may contain the source URL with credentials.
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 404 && options.notFoundIsNull) return null;
      if (response.status === 401 || response.status === 403)
        throw new GatewayError('unauthorized', operation, response.status);
      if (response.status === 400) throw new GatewayError('rejected', operation, response.status);
      if (response.status >= 500) throw new GatewayError('unavailable', operation, response.status);
      throw new GatewayError('protocol', operation, response.status);
    }
    try {
      return (await response.json()) as unknown;
    } catch {
      throw new GatewayError('protocol', operation, response.status);
    }
  }

  private async listAll(operation: string, path: string): Promise<Json[]> {
    const items: Json[] = [];
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const body = await this.call(operation, 'GET', `${path}?itemsPerPage=${PAGE_SIZE}&page=${page}`);
      if (!isObject(body) || !Array.isArray(body.items)) throw new GatewayError('protocol', operation);
      for (const item of body.items) if (isObject(item)) items.push(item);
      const pageCount = typeof body.pageCount === 'number' ? body.pageCount : 0;
      if (page + 1 >= pageCount) break;
    }
    return items;
  }

  private static assertPathName(operation: string, name: string): void {
    if (!PATH_NAME.test(name)) throw new GatewayError('rejected', operation);
  }

  async info(): Promise<GatewayInfo> {
    const body = await this.call('info', 'GET', '/v3/info');
    if (!isObject(body) || typeof body.version !== 'string') throw new GatewayError('protocol', 'info');
    return { version: body.version, startedAt: asString(body.started) };
  }

  async upsertPath(input: GatewayPathInput): Promise<void> {
    MediaMtxGateway.assertPathName('paths.replace', input.name);
    // Always the complete set: `replace` resets omitted fields to pathDefaults.
    await this.call('paths.replace', 'POST', `/v3/config/paths/replace/${input.name}`, {
      body: { source: input.sourceUrl, sourceOnDemand: input.onDemand, rtspTransport: input.transport },
    });
  }

  async deletePath(name: string): Promise<boolean> {
    MediaMtxGateway.assertPathName('paths.delete', name);
    const body = await this.call('paths.delete', 'DELETE', `/v3/config/paths/delete/${name}`, {
      notFoundIsNull: true,
    });
    return body !== null;
  }

  async listPathNames(): Promise<string[]> {
    const items = await this.listAll('paths.list', '/v3/config/paths/list');
    return items.map((item) => asString(item.name)).filter((name) => name !== '');
  }

  async getPathState(name: string): Promise<GatewayPathState | null> {
    MediaMtxGateway.assertPathName('paths.get', name);
    const body = await this.call('paths.get', 'GET', `/v3/paths/get/${name}`, { notFoundIsNull: true });
    if (body === null) return null;
    if (!isObject(body)) throw new GatewayError('protocol', 'paths.get');
    // `available` is the field to use; `online` is true even for idle/failing sources (STREAMING.md §5.3).
    const tracks = Array.isArray(body.tracks2)
      ? body.tracks2.filter(isObject).map((track) => ({ codec: asString(track.codec) }))
      : [];
    return {
      name,
      available: body.available === true,
      tracks: tracks.filter((track) => track.codec !== ''),
      readerCount: Array.isArray(body.readers) ? body.readers.length : 0,
    };
  }

  async getSourceState(name: string): Promise<GatewaySourceState | null> {
    MediaMtxGateway.assertPathName('sources.get', name);
    const body = await this.call('sources.get', 'GET', `/v3/paths/static-sources/get/${name}`, {
      notFoundIsNull: true,
    });
    if (body === null) return null;
    if (!isObject(body)) throw new GatewayError('protocol', 'sources.get');
    const state = body.state === 'idle' || body.state === 'error' ? body.state : 'running';
    return { state, lastError: asString(body.lastError), createdAt: asString(body.created) || null };
  }

  async listSessions(): Promise<GatewaySession[]> {
    const items = await this.listAll('sessions.list', '/v3/webrtc/sessions/list');
    return items
      .map((item) => ({
        id: asString(item.id),
        path: asString(item.path),
        query: asString(item.query),
        state: item.state === 'publish' ? ('publish' as const) : ('read' as const),
        expiresAt: typeof item.expiresAt === 'string' ? item.expiresAt : null,
      }))
      .filter((session) => session.id !== '');
  }

  async kickSession(id: string): Promise<boolean> {
    if (!SESSION_ID.test(id)) throw new GatewayError('rejected', 'sessions.kick');
    const body = await this.call('sessions.kick', 'POST', `/v3/webrtc/sessions/kick/${id}`, {
      notFoundIsNull: true,
    });
    return body !== null;
  }
}
