import { describe, expect, it } from 'vitest';
import { RtspUrlError, buildRtspUrl } from '../../src/integrations/streaming/rtsp-url';

/** The source URL handed to the gateway: always valid, credentials always percent-encoded. */
describe('buildRtspUrl', () => {
  it('builds a plain URL without credentials', () => {
    expect(buildRtspUrl({ address: '192.168.1.10', port: 554, path: '/Streaming/Channels/101' })).toBe(
      'rtsp://192.168.1.10:554/Streaming/Channels/101',
    );
  });

  it('percent-encodes every reserved character of the credentials', () => {
    const url = buildRtspUrl({
      address: '10.0.0.7',
      port: 8554,
      path: '/h264',
      username: 'cam user@site',
      password: "p@ss:w/rd#1?&x=%y!'()*",
    });
    expect(url).toBe(
      'rtsp://cam%20user%40site:p%40ss%3Aw%2Frd%231%3F%26x%3D%25y%21%27%28%29%2A@10.0.0.7:8554/h264',
    );
    const parsed = new URL(url);
    expect(parsed.hostname).toBe('10.0.0.7');
    expect(decodeURIComponent(parsed.username)).toBe('cam user@site');
    expect(decodeURIComponent(parsed.password)).toBe("p@ss:w/rd#1?&x=%y!'()*");
  });

  it('matches the fixture of the fake camera (docs/STREAMING.md §14)', () => {
    expect(
      buildRtspUrl({
        address: '127.0.0.1',
        port: 8554,
        path: '/h264',
        username: 'camuser2',
        password: 'p@ss#w&rd=1+x',
      }),
    ).toBe('rtsp://camuser2:p%40ss%23w%26rd%3D1%2Bx@127.0.0.1:8554/h264');
  });

  it('supports username-only and password-only credentials', () => {
    expect(buildRtspUrl({ address: '10.0.0.7', port: 554, path: '/s', username: 'admin' })).toBe(
      'rtsp://admin@10.0.0.7:554/s',
    );
    expect(buildRtspUrl({ address: '10.0.0.7', port: 554, path: '/s', password: 'only' })).toBe(
      'rtsp://:only@10.0.0.7:554/s',
    );
    expect(buildRtspUrl({ address: '10.0.0.7', port: 554, path: '/s', username: '', password: null })).toBe(
      'rtsp://10.0.0.7:554/s',
    );
  });

  it('brackets IPv6 addresses', () => {
    expect(buildRtspUrl({ address: 'fd12:3456::9', port: 554, path: '/live' })).toBe(
      'rtsp://[fd12:3456::9]:554/live',
    );
  });

  it('keeps a query in the path and escapes characters that would break the URL', () => {
    expect(
      buildRtspUrl({ address: '10.0.0.7', port: 554, path: '/cam/realmonitor?channel=1&subtype=0' }),
    ).toBe('rtsp://10.0.0.7:554/cam/realmonitor?channel=1&subtype=0');
    // "#" would start a fragment, "[" / "{" / quotes / non-ASCII are not URL characters.
    expect(buildRtspUrl({ address: '10.0.0.7', port: 554, path: '/a#b[1]{x}"é' })).toBe(
      'rtsp://10.0.0.7:554/a%23b%5B1%5D%7Bx%7D%22%C3%A9',
    );
    // An existing escape is kept, a stray "%" is escaped.
    expect(buildRtspUrl({ address: '10.0.0.7', port: 554, path: '/a%20b/100%' })).toBe(
      'rtsp://10.0.0.7:554/a%20b/100%25',
    );
  });

  it('cannot be tricked into another host by the path or the credentials', () => {
    for (const path of ['/@evil.example/x', '//evil.example/x', '/x?@evil.example', '/\\evil.example']) {
      const parsed = new URL(buildRtspUrl({ address: '10.0.0.7', port: 554, path, username: 'u', password: 'p' }));
      expect(parsed.hostname, path).toBe('10.0.0.7');
      expect(parsed.port, path).toBe('554');
    }
    const parsed = new URL(
      buildRtspUrl({ address: '10.0.0.7', port: 554, path: '/s', username: 'u@evil.example:1', password: '@x/' }),
    );
    expect(parsed.hostname).toBe('10.0.0.7');
  });

  it('refuses hostnames, bad ports and bad paths — with errors that carry no values', () => {
    const cases: Array<[Parameters<typeof buildRtspUrl>[0], string]> = [
      [{ address: 'camera.local', port: 554, path: '/s' }, 'address'],
      [{ address: '10.0.0.7', port: 0, path: '/s' }, 'port'],
      [{ address: '10.0.0.7', port: 70000, path: '/s' }, 'port'],
      [{ address: '10.0.0.7', port: 554.5, path: '/s' }, 'port'],
      [{ address: '10.0.0.7', port: 554, path: 's' }, 'path'],
      [{ address: '10.0.0.7', port: 554, path: '/a b' }, 'path'],
      [{ address: '10.0.0.7', port: 554, path: '/a\r\nDESCRIBE' }, 'path'],
    ];
    for (const [target, reason] of cases) {
      let caught: unknown;
      try {
        buildRtspUrl({ ...target, username: 'secret-user', password: 'secret-pass' });
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(target)).toBeInstanceOf(RtspUrlError);
      const message = (caught as Error).message;
      expect(message).toBe(`cannot build RTSP URL: invalid ${reason}`);
      expect(message).not.toContain('secret');
    }
  });
});
