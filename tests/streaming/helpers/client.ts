import { io, type Socket } from 'socket.io-client';
import { LAB, apiUrl } from './lab';

/**
 * A browser-like client for the RUNNING API (real HTTP, cookies, CSRF header, Origin) and a
 * Socket.IO listener. Every response body and every realtime payload is recorded so the suite
 * can prove at the end that no secret ever left the API.
 */

export type Recorded = { who: string; method: string; path: string; status: number; text: string };

/** Everything any client received during the run (stream tokens are replaced before recording). */
export const transcript: Recorded[] = [];
/** Every stream token issued during the run — must appear nowhere else. */
export const issuedTokens: string[] = [];
/** Every realtime payload received during the run. */
export const realtimeEvents: Array<{ who: string; event: string; payload: unknown; at: number }> = [];

export type ApiResponse<T = unknown> = { status: number; body: T; text: string; headers: Headers };
export type ErrorBody = {
  error: { code: string; message: string; details?: Array<Record<string, unknown>> };
};
export type Envelope<T> = {
  data: T;
  meta?: { page: number; pageSize: number; total: number; totalPages: number };
};

type Cookie = { value: string; path: string };

export class ApiSession {
  private readonly cookies = new Map<string, Cookie>();
  private socket: Socket | null = null;

  constructor(readonly who: string) {}

  private cookieHeader(pathname: string): string {
    return [...this.cookies.entries()]
      .filter(
        ([, cookie]) =>
          cookie.path === '/' || pathname === cookie.path || pathname.startsWith(`${cookie.path}/`),
      )
      .map(([name, cookie]) => `${name}=${encodeURIComponent(cookie.value)}`)
      .join('; ');
  }

  private absorb(headers: Headers): void {
    for (const line of headers.getSetCookie()) {
      const [pair = '', ...attributes] = line.split(';').map((part) => part.trim());
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator);
      const value = decodeURIComponent(pair.slice(separator + 1));
      const attribute = (key: string) =>
        attributes.find((entry) => entry.toLowerCase().startsWith(`${key}=`))?.slice(key.length + 1);
      const expires = attribute('expires');
      const gone =
        attribute('max-age') === '0' || (expires !== undefined && Date.parse(expires) <= Date.now());
      if (value === '' || gone) this.cookies.delete(name);
      else this.cookies.set(name, { value, path: attribute('path') ?? '/' });
    }
  }

  private async send(
    method: string,
    pathname: string,
    body: unknown,
    extraHeaders: Record<string, string>,
  ): Promise<ApiResponse> {
    const headers: Record<string, string> = {
      Origin: LAB.webOrigin,
      Accept: 'application/json',
      ...extraHeaders,
    };
    const cookie = this.cookieHeader(pathname.split('?')[0] ?? pathname);
    if (cookie) headers.Cookie = cookie;
    const csrf = this.cookies.get('cctv_csrf')?.value;
    if (method !== 'GET' && csrf) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const response = await fetch(apiUrl(pathname), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    this.absorb(response.headers);
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      parsed = null;
    }

    // A stream token is returned exactly once, by design; keep it out of the transcript so the
    // leak scan can assert that it shows up NOWHERE else.
    let recorded = text;
    const token = (parsed as { data?: { token?: unknown } } | null)?.data?.token;
    if (typeof token === 'string' && /\/stream-session$/.test(pathname)) {
      issuedTokens.push(token);
      recorded = text.split(token).join('<stream-token>');
    }
    transcript.push({ who: this.who, method, path: pathname, status: response.status, text: recorded });
    return { status: response.status, body: parsed, text, headers: response.headers };
  }

  /** One request; refreshes the access cookie once on `401 UNAUTHENTICATED` like the web app. */
  async request<T = unknown>(
    method: string,
    pathname: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<ApiResponse<T>> {
    let response = await this.send(method, pathname, body, headers);
    const code = (response.body as ErrorBody | null)?.error?.code;
    if (response.status === 401 && code === 'UNAUTHENTICATED' && !pathname.includes('/auth/')) {
      const refreshed = await this.send('POST', '/api/v1/auth/refresh', undefined, {});
      if (refreshed.status === 200) response = await this.send(method, pathname, body, headers);
    }
    return response as ApiResponse<T>;
  }

  get = <T = unknown>(pathname: string) => this.request<T>('GET', pathname);
  post = <T = unknown>(pathname: string, body?: unknown, headers?: Record<string, string>) =>
    this.request<T>('POST', pathname, body, headers);
  put = <T = unknown>(pathname: string, body?: unknown) => this.request<T>('PUT', pathname, body);
  patch = <T = unknown>(pathname: string, body?: unknown) => this.request<T>('PATCH', pathname, body);
  delete = <T = unknown>(pathname: string) => this.request<T>('DELETE', pathname);

  async login(email: string, password: string): Promise<ApiResponse> {
    await this.send('GET', '/api/v1/auth/csrf', undefined, {});
    return this.send('POST', '/api/v1/auth/login', { email, password }, {});
  }

  /** Opens the realtime connection of this session and records everything it receives. */
  async connectRealtime(): Promise<void> {
    this.socket?.disconnect();
    const socket = io(apiUrl(''), {
      path: '/socket.io',
      transports: ['websocket'],
      extraHeaders: { Cookie: this.cookieHeader('/'), Origin: LAB.webOrigin },
      reconnection: true,
      reconnectionDelay: 500,
    });
    socket.onAny((event: string, payload: unknown) => {
      realtimeEvents.push({ who: this.who, event, payload, at: Date.now() });
    });
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.who}: realtime connection timed out`)), 10_000);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('connect_error', (error) => {
        clearTimeout(timer);
        reject(new Error(`${this.who}: realtime connection refused (${error.message})`));
      });
    });
  }

  closeRealtime(): void {
    this.socket?.disconnect();
    this.socket = null;
  }
}

export async function loginAs(who: string, email: string, password: string): Promise<ApiSession> {
  const session = new ApiSession(who);
  const response = await session.login(email, password);
  if (response.status !== 200)
    throw new Error(`login of ${email} failed: ${response.status} ${response.text}`);
  return session;
}

/** Realtime payloads `who` received for `event`, optionally only those after `since` (epoch ms). */
export function eventsFor<T = Record<string, unknown>>(who: string, event: string, since = 0): T[] {
  return realtimeEvents
    .filter((entry) => entry.who === who && entry.event === event && entry.at >= since)
    .map((entry) => entry.payload as T);
}
