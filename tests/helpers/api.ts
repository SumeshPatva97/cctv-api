import type { Express } from 'express';
import supertest from 'supertest';
import { createApp } from '../../src/app';
import { ACCESS_COOKIE, CSRF_COOKIE, REFRESH_COOKIE } from '../../src/common/auth/cookies';
import { createSession } from '../../src/common/auth/sessions';
import { issueCsrfToken, signAccessToken } from '../../src/common/auth/tokens';
import { prisma } from '../../src/common/db/prisma';
import { TEST_PASSWORD } from './factories';

/** The application under test (built once per test file from the module registry). */
export const app: Express = createApp();

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type StoredCookie = { value: string; path: string };

/**
 * A browser-like API client on top of Supertest: keeps cookies between requests (honouring
 * their Path), and sends `X-CSRF-Token` on every mutation — exactly what the web app does.
 *
 *   const client = await loginAs(user);            // authenticated: cookies + CSRF token
 *   await client.post('/api/v1/sites', { name: 'HQ' }).expect(201);
 *
 *   const anonymous = new ApiClient();             // no cookies yet
 *   await anonymous.fetchCsrf();
 */
export class ApiClient {
  readonly cookies = new Map<string, StoredCookie>();
  /** Set to false to simulate a client that omits the CSRF header. */
  sendCsrfHeader = true;
  sessionId: string | null = null;

  constructor(private readonly target: Express = app) {}

  cookie(name: string): string | undefined {
    return this.cookies.get(name)?.value;
  }

  setCookie(name: string, value: string, path = '/'): void {
    this.cookies.set(name, { value, path });
  }

  get csrfToken(): string | undefined {
    return this.cookie(CSRF_COOKIE);
  }

  request(method: Method, path: string): supertest.Test {
    const test = supertest(this.target)[method](path);
    const pathname = path.split('?')[0] ?? path;
    const header = [...this.cookies.entries()]
      .filter(
        ([, cookie]) =>
          pathname === cookie.path ||
          pathname.startsWith(cookie.path.replace(/\/?$/, '/')) ||
          cookie.path === '/',
      )
      .map(([name, cookie]) => `${name}=${cookie.value}`)
      .join('; ');
    if (header) void test.set('Cookie', header);
    if (method !== 'get' && this.sendCsrfHeader && this.csrfToken)
      void test.set('X-CSRF-Token', this.csrfToken);
    test.on('response', (response: { headers: Record<string, string | string[] | undefined> }) => {
      this.absorb(response.headers['set-cookie']);
    });
    return test;
  }

  get(path: string): supertest.Test {
    return this.request('get', path);
  }

  post(path: string, body?: object): supertest.Test {
    return body === undefined ? this.request('post', path) : this.request('post', path).send(body);
  }

  put(path: string, body?: object): supertest.Test {
    return body === undefined ? this.request('put', path) : this.request('put', path).send(body);
  }

  patch(path: string, body?: object): supertest.Test {
    return body === undefined ? this.request('patch', path) : this.request('patch', path).send(body);
  }

  delete(path: string): supertest.Test {
    return this.request('delete', path);
  }

  /** GET /auth/csrf — stores the cookie like a browser would. */
  async fetchCsrf(): Promise<string> {
    const response = await this.get('/api/v1/auth/csrf').expect(200);
    return (response.body as { data: { csrfToken: string } }).data.csrfToken;
  }

  /** Full HTTP login (CSRF + POST /auth/login). Returns the Supertest response. */
  async login(email: string, password: string = TEST_PASSWORD): Promise<supertest.Response> {
    if (!this.csrfToken) await this.fetchCsrf();
    return this.post('/api/v1/auth/login', { email, password });
  }

  private absorb(setCookie: string | string[] | undefined): void {
    const lines = setCookie === undefined ? [] : Array.isArray(setCookie) ? setCookie : [setCookie];
    for (const line of lines) {
      const [pair = '', ...attributes] = line.split(';').map((part) => part.trim());
      const separator = pair.indexOf('=');
      if (separator <= 0) continue;
      const name = pair.slice(0, separator);
      const value = decodeURIComponent(pair.slice(separator + 1));
      const attribute = (key: string) =>
        attributes.find((entry) => entry.toLowerCase().startsWith(`${key}=`))?.slice(key.length + 1);
      const expires = attribute('expires');
      const expired =
        attribute('max-age') === '0' || (expires !== undefined && new Date(expires).getTime() <= Date.now());
      if (value === '' || expired) this.cookies.delete(name);
      else this.cookies.set(name, { value, path: attribute('path') ?? '/' });
    }
  }
}

/**
 * An authenticated client for `user`: creates a real session row and the three cookies
 * (access JWT, refresh token, CSRF) without paying for an Argon2 verification.
 * The HTTP login flow itself is covered by the auth tests via `client.login()`.
 */
export async function loginAs(
  user: { id: string; organizationId: string },
  target: Express = app,
): Promise<ApiClient> {
  const client = new ApiClient(target);
  const { session, refreshToken } = await createSession(prisma, {
    userId: user.id,
    organizationId: user.organizationId,
    ipAddress: '127.0.0.1',
    userAgent: 'vitest',
  });
  client.sessionId = session.id;
  client.setCookie(
    ACCESS_COOKIE,
    signAccessToken({ userId: user.id, sessionId: session.id, organizationId: user.organizationId }),
  );
  client.setCookie(REFRESH_COOKIE, refreshToken, '/api/v1/auth');
  client.setCookie(CSRF_COOKIE, issueCsrfToken());
  return client;
}

/** Shape assertions shared by many tests. */
export type ErrorBody = {
  error: { code: string; message: string; requestId: string; details: Array<Record<string, unknown>> };
};
