import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LAB, controlPassword } from './lab';

/**
 * Direct views of the REAL gateway, used only to check what the API did to it:
 *   - the Control API (read-only calls, authorized through the API's own auth hook),
 *   - a bare WHEP POST (status of an authorization decision, without a browser),
 *   - a real browser playing a stream session (scripts/streaming/whep-probe.mjs, Edge).
 */

const basic = (): string =>
  `Basic ${Buffer.from(`${LAB.controlUser}:${controlPassword()}`, 'utf8').toString('base64')}`;

export async function control(
  method: 'GET',
  pathname: string,
): Promise<{ status: number; body: unknown; text: string }> {
  const response = await fetch(`${LAB.controlUrl}${pathname}`, {
    method,
    headers: { Authorization: basic() },
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: response.status, body, text };
}

export type GatewayViewer = {
  id: string;
  path: string;
  query: string;
  state: string;
  expiresAt: string | null;
  peerConnectionEstablished: boolean;
  outboundBytes: number;
};

export async function listViewers(): Promise<GatewayViewer[]> {
  const result = await control('GET', '/v3/webrtc/sessions/list?itemsPerPage=1000&page=0');
  return ((result.body as { items?: GatewayViewer[] } | null)?.items ?? []) as GatewayViewer[];
}

/** Viewers the gateway attributes to one stream session (`sid` in the WHEP URL). */
export async function viewersOf(sessionId: string): Promise<GatewayViewer[]> {
  return (await listViewers()).filter((viewer) => new URLSearchParams(viewer.query).get('sid') === sessionId);
}

export type ConfiguredPath = { name: string; source: string; sourceOnDemand: boolean; rtspTransport: string };

/** Every path in the gateway's runtime configuration plus the raw JSON (for leak checks). */
export async function configuredPaths(): Promise<{ paths: ConfiguredPath[]; raw: string }> {
  const result = await control('GET', '/v3/config/paths/list?itemsPerPage=1000&page=0');
  return {
    paths: ((result.body as { items?: ConfiguredPath[] } | null)?.items ?? []) as ConfiguredPath[],
    raw: result.text,
  };
}

export async function gatewayInfo(): Promise<{ version: string; started: string } | null> {
  try {
    const result = await control('GET', '/v3/info');
    return result.status === 200 ? (result.body as { version: string; started: string }) : null;
  } catch {
    return null;
  }
}

/**
 * A WHEP (or WHIP) POST with a syntactically useless offer: the gateway authorizes before it
 * looks at the SDP, so the status tells the authorization decision (401 = denied by the hook,
 * 400 = authorized but bad offer / path not configured). Denials take ~2–3 s (gateway pause).
 */
export async function whepPost(
  url: string,
  token: string | null,
): Promise<{ status: number; error: string; ms: number }> {
  const started = Date.now();
  // The gateway listens on IPv4; Node may try `localhost` as ::1 first (browsers fall back).
  const response = await fetch(url.replace('//localhost:', '//127.0.0.1:'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/sdp',
      Origin: LAB.webOrigin,
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: 'v=0\r\n',
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let error = '';
  try {
    error = String((JSON.parse(text) as { error?: unknown }).error ?? '');
  } catch {
    error = text.slice(0, 200);
  }
  return { status: response.status, error, ms: Date.now() - started };
}

// ───────────────────────── browser probe ─────────────────────────

export type ProbeSample = {
  at: number;
  connectionState: string;
  iceConnectionState: string;
  framesDecoded: number | null;
};

export type ProbeResult<T = unknown> = {
  outcome: 'live' | 'rejected' | 'no_media' | 'error';
  browser: string;
  browserVersion: string | null;
  http: { status: number; bodySnippet: string; location: string | null } | null;
  error: string | null;
  atLive?: {
    connectionState: string;
    videoWidth: number;
    videoHeight: number;
    audioTracks: number;
    firstFrameAtMs: number | null;
    stats: { video: { framesDecoded: number; codec: string | null } | null; audio: unknown } | null;
  };
  onLive?: T;
  holdSamples?: ProbeSample[];
  answerMedia: Array<{ kind: string; direction: string | null }>;
  answerCodecs: string[];
  final: {
    connectionState: string | null;
    deleteStatus: number | string | null;
    audioTracks: number;
    videoTracks: number;
  };
  events: Array<{ t: number; type: string; value: unknown }>;
};

type ProbeOptions = {
  whepUrl: string;
  token: string | null;
  browser?: string;
  origin?: string;
  withAudio?: boolean;
  iceServers?: unknown[];
  liveTimeoutMs?: number;
  holdMs?: number;
  teardown?: boolean;
};
type ProbeSnapshot = { stats: { video: { framesDecoded: number | null } | null } | null };
type ProbeHooks<T> = {
  onLive?: (context: { snapshot: unknown; snap: () => Promise<ProbeSnapshot> }) => Promise<T>;
};
/** What `onLive` gets: a way to read the browser's decoded-frame counter while it runs. */
export type LiveContext = { framesDecoded: () => Promise<number | null> };
type ProbeModule = { runProbe: <T>(options: ProbeOptions, hooks?: ProbeHooks<T>) => Promise<ProbeResult<T>> };

let probeModule: Promise<ProbeModule> | null = null;

/**
 * Plays `session` in a real browser (Microsoft Edge through Playwright) from a page on the web
 * origin — a genuine cross-origin WHEP request — and reports what the browser saw. `onLive`
 * runs once frames are being decoded; afterwards the probe keeps sampling once a second for
 * `holdMs`, so a kick shows up as `framesDecoded` standing still.
 */
export function watch<T = undefined>(
  session: { whepUrl: string; token: string | null; iceServers?: unknown[] },
  options: {
    holdMs?: number;
    teardown?: boolean;
    onLive?: (context: LiveContext) => Promise<T>;
    withAudio?: boolean;
  } = {},
): Promise<ProbeResult<T>> {
  probeModule ??= import(
    /* @vite-ignore */ pathToFileURL(
      path.resolve(__dirname, '..', '..', '..', 'scripts', 'streaming', 'whep-probe.mjs'),
    ).href
  ) as Promise<ProbeModule>;
  return probeModule.then(({ runProbe }) =>
    runProbe<T>(
      {
        whepUrl: session.whepUrl,
        token: session.token,
        browser: process.env.STREAMING_E2E_BROWSER ?? 'msedge',
        origin: LAB.webOrigin,
        iceServers: session.iceServers ?? [],
        withAudio: options.withAudio ?? false,
        liveTimeoutMs: 20_000,
        holdMs: options.holdMs ?? 2_000,
        teardown: options.teardown ?? true,
      },
      options.onLive
        ? {
            onLive: ({ snap }) =>
              options.onLive!({
                framesDecoded: async () => (await snap()).stats?.video?.framesDecoded ?? null,
              }),
          }
        : {},
    ),
  );
}

/** True when the last `count` samples show no new decoded frame. */
export function framesStalled(samples: readonly ProbeSample[] | undefined, count = 3): boolean {
  if (!samples || samples.length < count) return false;
  const tail = samples.slice(-count).map((sample) => sample.framesDecoded);
  return tail.every((frames) => frames !== null && frames === tail[0]);
}
