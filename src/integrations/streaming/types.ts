/**
 * The media gateway as the API sees it. `MediaMtxGateway` (mediamtx-gateway.ts) talks to the
 * MediaMTX v1.21.4 Control API; tests substitute `FakeStreamingGateway` or point the real client
 * at an in-process fake Control API. Behaviour notes: docs/STREAMING.md §5–§8.
 *
 * Nothing in this interface returns credentials or RTSP URLs, and implementations must never log
 * request bodies or gateway error bodies (MediaMTX echoes a rejected source URL including its
 * password — docs/STREAMING.md §5.2).
 */

export type GatewayTransport = 'tcp' | 'udp';

export type GatewayPathInput = {
  /** Opaque path name (`cam_<32 hex>` or `test_<32 hex>`). */
  name: string;
  /** Complete `rtsp://user:pass@ip:port/path` URL. SECRET — built by rtsp-url.ts, never logged. */
  sourceUrl: string;
  transport: GatewayTransport;
  /** true: pull only while somebody watches (camera paths). false: connect now (probe paths). */
  onDemand: boolean;
};

export type GatewayTrack = { codec: string };

export type GatewayPathState = {
  name: string;
  /** A stream is currently available to readers. */
  available: boolean;
  tracks: GatewayTrack[];
  readerCount: number;
};

export type GatewaySourceState = {
  /** `idle` = on-demand source not started; `running` = connecting or connected; `error` = see lastError. */
  state: 'idle' | 'running' | 'error';
  /** Raw gateway text (contains camera host:port). Classify it — never return or log it. */
  lastError: string;
  /** When the gateway created this source (ISO 8601), if reported. */
  createdAt: string | null;
};

export type GatewaySession = {
  /** Gateway session id — the same value the auth hook receives as `id`. */
  id: string;
  path: string;
  /** Raw query string of the WHEP URL the viewer used (we issue `sid=<stream session id>`). */
  query: string;
  state: 'read' | 'publish';
  expiresAt: string | null;
};

export type GatewayInfo = { version: string; startedAt: string };

export interface StreamingGateway {
  /** Cheap reachability + credentials check. Throws GatewayError when the gateway cannot be used. */
  info(): Promise<GatewayInfo>;
  /** Creates or replaces a path (idempotent; an identical replace does not disturb viewers). */
  upsertPath(input: GatewayPathInput): Promise<void>;
  /** Removes a path and drops its viewers. Resolves false when the path did not exist. */
  deletePath(name: string): Promise<boolean>;
  /** Names of every configured path. */
  listPathNames(): Promise<string[]>;
  /** Runtime state of a path; null when the path does not exist. */
  getPathState(name: string): Promise<GatewayPathState | null>;
  /** State of the RTSP source behind a path; null when the path does not exist. */
  getSourceState(name: string): Promise<GatewaySourceState | null>;
  /** Every WebRTC session currently known to the gateway. */
  listSessions(): Promise<GatewaySession[]>;
  /** Kicks one viewer. Resolves false when the session was already gone. */
  kickSession(id: string): Promise<boolean>;
}
