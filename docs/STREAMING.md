# Streaming integration notes (camera → MediaMTX → browser)

Status: **Phase A and Phase B complete.** Phase A: one RTSP → MediaMTX → WebRTC (WHEP) live-view
path was stood up and proven on a Windows 11 dev machine with a stub standing in for the API —
§1–§16 are those notes. Phase B: the camera/stream API module was written against them and proven
with the **real API** issuing tokens to the **real gateway** and a real browser decoding video,
from the API side (`npm run test:streaming`) and through the admin panel
(`cctv-admin-panel/tests/e2e/camera-real`). **Where the real API differs from the stub-era notes,
[§17](#17-the-real-api-what-was-built-and-where-it-differs) is authoritative.** Everything in this
file was observed on **MediaMTX v1.21.4** unless it is listed under [§15 Not verified](#15-not-verified-here).

Conventions: "gateway" = the MediaMTX instance browsers talk to. "fake camera" = a second MediaMTX
instance that plays the role of an IP camera. "hook" = the API endpoint MediaMTX calls to authorize.

Contents: [1 Versions](#1-pinned-versions-and-checksums) · [2 Quick start](#2-quick-start-local)
· [3 Topology and configuration](#3-topology-and-configuration) · [4 Auth hook](#4-auth-hook)
· [5 Control API](#5-control-api-reference-what-the-api-module-calls) · [6 Path lifecycle](#6-path-lifecycle)
· [7 Health mapping](#7-health-and-connection-test-mapping) · [8 Sessions, expiry, kick](#8-sessions-expiry-revocation)
· [9 WHEP in the browser](#9-whep-in-the-browser) · [10 Codecs](#10-codec-compatibility-matrix-observed)
· [11 Audio](#11-audio) · [12 Secrets and logs](#12-secrets-credentials-and-logs)
· [13 Production network](#13-production-network-notes) · [14 Fake camera / CI](#14-fake-camera-and-ci)
· [15 Not verified](#15-not-verified-here) · [16 Contract feedback](#16-feedback-on-api-contractmd-8)
· [17 The real API](#17-the-real-api-what-was-built-and-where-it-differs)

---

## 1. Pinned versions and checksums

| Tool | Version | Source | SHA-256 |
|---|---|---|---|
| MediaMTX | **v1.21.4** (published 2026-11-15) | `https://github.com/bluenviron/mediamtx/releases/download/v1.21.4/mediamtx_v1.21.4_windows_amd64.zip` | `835645b2700ffce4d2b6cb04bfa0aadce95335da6dfc0d7c2114e6da585734f8` (zip; equals the entry in the release's `checksums.sha256`) |
| MediaMTX (Linux, for the container image) | v1.21.4 | `mediamtx_v1.21.4_linux_amd64.tar.gz` | `be0c05d9c8af8338116977e7f1c3fcb409fbf882075e5ab075cf8baad76a59d2` (from `checksums.sha256`; the Linux build itself was not run here) |
| ffmpeg | 6.1.1 "essentials" static build (gyan.dev) via npm `ffmpeg-static@5.3.0` | npm registry → binary release `b6.1.1` | `04e1307997530f9cf2fe35cba2ca7e8875ca91da02f89d6c7243df819c94ad00` (`ffmpeg.exe`, as downloaded on this machine) |
| playwright-core | 1.65.1 | npm | (npm lock integrity) |
| Browsers used | Microsoft Edge 158.0.4370.45, Google Chrome 158.0.8127.88, Playwright Chromium 159.0.8154.6 (headless shell) | installed / Playwright CDN | — |

`scripts/streaming/install-tools.ps1` downloads MediaMTX, verifies the zip against **both** the
pinned hash and the release's `checksums.sha256`, verifies the ffmpeg binary hash, and installs
playwright-core. Everything goes to `%LOCALAPPDATA%\cctv-crm-dev\tools\` (and
`...\streaming-lab\` for playwright-core) — nothing in the repo, nothing system-wide, no service.
Run here: the script's MediaMTX download + double checksum branch, and its verify-only path for all
three tools. (ffmpeg-static and playwright-core were first installed by hand with the same `npm install`
the script uses; the script's own npm branches were not re-executed.)

Never use `mediamtx --upgrade` or a `:latest` image tag: config keys and Control API routes change
between minor versions (e.g. v1.21 enables a MoQ server by default and uses
`/v3/webrtc/sessions/...`, older versions used `/v3/webrtcsessions/...`).

## 2. Quick start (local)

```powershell
cd cctv-api\scripts\streaming
.\install-tools.ps1                 # once (add -WithChromium for Playwright's own Chromium)
.\smoke.ps1                         # full end-to-end check with a stub auth server; stops everything afterwards
.\smoke.ps1 -Browser chrome         # msedge (default) | chrome | chromium

# The real API in the loop (§17)
.\smoke-api.ps1                     # ONE command: starts the whole stack, runs `npm run test:streaming`, stops everything
.\start-stack.ps1                   # or by hand: lab database + fake camera + gateway + cctv-api on :4100
.\start-stack.ps1 -SkipDatabase -SessionTtlSeconds 30   # restart the API only, e.g. with a short stream-session lifetime
node .\whep-probe.mjs --whep-url "<whepUrl from POST /cameras/:id/stream-session, including ?sid=…>" --token <token> --expect live
.\stop-api.ps1                      # the API only
.\stop-all.ps1                      # stops API, gateway, fake camera, ffmpeg, stub; sweeps orphans; checks ports

# The pieces on their own
.\start-fake-camera.ps1             # RTSP camera on 127.0.0.1:8554 + ffmpeg test patterns
.\start-gateway.ps1                 # gateway: WHEP 127.0.0.1:8889, Control API 127.0.0.1:9997, ICE 127.0.0.1:8189
```

The admin panel has the same one-command check through the UI:
`node tests/e2e/camera-real/run.mjs` in `cctv-admin-panel` (§17.5).

| File | Purpose |
|---|---|
| `docker/mediamtx/mediamtx.yml` | Production-shaped gateway config (fully commented). |
| `docker/mediamtx/mediamtx.dev.yml` | Same design, loopback-only, for local development. |
| `docker/mediamtx/fake-camera.yml` | Fake RTSP camera (credentials required to read). |
| `scripts/streaming/_common.ps1` | Shared helpers: pinned versions, PID tracking, `Invoke-ControlApi`. |
| `scripts/streaming/install-tools.ps1` | Pinned downloads + checksum verification. |
| `scripts/streaming/start-gateway.ps1`, `stop-gateway.ps1` | Gateway process (`-AuthHookUrl`, `-Config`, `-ExtraEnv`). |
| `scripts/streaming/start-fake-camera.ps1`, `stop-fake-camera.ps1` | Fake camera + ffmpeg publishers (`-Streams`, `-NoPublishers`, `-PublishersOnly`). |
| `scripts/streaming/stop-all.ps1` | Stops everything tracked, kills any stray process running from the tools directory, verifies ports 8554/8889/9997/9996 are free. |
| `scripts/streaming/smoke.ps1` | 7 end-to-end checks with the stub (see §2.1). Exit code 0 = all passed. |
| `scripts/streaming/start-stack.ps1` | The whole lab with the real API: migrates + seeds `cctv_crm_cam_e2e`, fake camera, gateway (hook → this API), API on :4100. `-SkipDatabase`, `-SessionTtlSeconds`, `-HealthIntervalSeconds`, `-AllowedCidrs`, `-WebOrigins`. |
| `scripts/streaming/start-api.ps1`, `stop-api.ps1` | The lab API process alone. Configured only through environment variables — the repository's `.env` supplies keys and is never edited. |
| `scripts/streaming/smoke-api.ps1` | One command for the real-API check: `npm run test:streaming`, then `stop-all.ps1`. Exit code 0 = every test passed. `-KeepRunning` leaves the stack up. |
| `tests/streaming/` | The real-gateway suite (`real-gateway.e2e.ts`, own Vitest config). **Not** part of `npm test` / CI. Evidence of the last run: `…\streaming-run\logs\real-gateway-evidence.json`. |
| `scripts/streaming/stub-auth-server.mjs` | Dependency-free stand-in for the API hook; implements the decision rules of §4.3. |
| `scripts/streaming/whep-probe.mjs` | Real-browser WHEP probe (Playwright); accepts `--whep-url` and `--token`. |

PIDs are tracked in `%LOCALAPPDATA%\cctv-crm-dev\streaming-run\pids`, logs in `...\streaming-run\logs`.

### 2.1 What the smoke test checks (all passed with Edge, Chrome and Chromium)

1. path added through the Control API → browser plays it (`connectionState=connected`, `framesDecoded>0`, `videoWidth=640`)
2. no token / unknown token / token of path A on path B → WHEP `401`
3. WHIP publish with a valid read token → `401`
4. kick via Control API → session gone, browser `connectionState=disconnected`, frames stalled
5. camera password not readable through the Control API (`rtsp://<redacted>:<redacted>@…`)
6. path deleted → config `404`, new WHEP `400 … is not configured`
7. wrong camera password → source `state=error`, `lastError='bad status code: 401 (Unauthorized)'`

## 3. Topology and configuration

```text
IP camera / NVR ──RTSP over TCP (private net)──▶ MediaMTX gateway ──WebRTC (WHEP + ICE)──▶ browser
                                                   │  ▲
                              POST auth hook       │  │  Control API (private): paths, sessions, kick
                                                   ▼  │
                                                  cctv-api
```

Validated design (the target design held; deviations are marked **changed**):

* The gateway only **pulls** RTSP (`source: rtsp://…`, `sourceOnDemand: true`, `rtspTransport: tcp`).
  It has no RTSP/RTMP/HLS/SRT/**MoQ** listener (MoQ is on by default in v1.21 and must be disabled).
  With the production config the only listeners are `8889/tcp` (WHEP), `8189/udp+tcp` (ICE) and
  `9997/tcp` (Control API) — confirmed with `Get-NetTCPConnection`/`Get-NetUDPEndpoint`.
* `authMethod: http`: MediaMTX calls the API for every action; the browser sends the stream token
  as `Authorization: Bearer <token>` on the WHEP `POST`.
* **changed** — hook authentication: use URL userinfo (`http://mediamtx:<secret>@host/internal/mediamtx/auth`),
  not `?secret=`. See §4.1.
* **changed** — session expiry is enforced by MediaMTX itself when the hook answers
  `{"expireAt": …}` (§4.4). The API only has to kick for *revocation*.
* **changed** — Control API calls are *not* excluded from the hook (`authHTTPExclude: []`), so the API
  authenticates to the Control API with Basic credentials that its own hook validates (§5.1).
* Camera paths are created at runtime through the Control API and live **in memory only** (§6).

### 3.1 `MTX_*` environment overrides (verified)

MediaMTX does **not** expand `${VAR}` inside the YAML (tested: `logLevel: ${X}` → `invalid log level: '${X}'`).
Every parameter can instead be overridden by an environment variable `MTX_<PARAMNAME UPPERCASE>`;
lists are comma-separated. Verified by reading the effective config back from
`GET /v3/config/global/get`:

| Variable | Verified effect |
|---|---|
| `MTX_AUTHHTTPADDRESS` | hook URL (this is how the secret is injected) |
| `MTX_LOGLEVEL=debug` | log level |
| `MTX_WEBRTCADDITIONALHOSTS=203.0.113.10,gw.example.test` | list parameter; the IP shows up as an ICE candidate in the SDP answer |
| `MTX_WEBRTCALLOWORIGINS=http://localhost:5173,https://app.example.com` | CORS allow list |
| `MTX_WEBRTCADDRESS`, `MTX_WEBRTCLOCALUDPADDRESS`, `MTX_WEBRTCLOCALTCPADDRESS` | listener addresses |
| `MTX_RTSPAUTHMETHODS=digest` (fake camera) | list parameter |

`mediamtx --validate-conf=<file>` honours the same variables. The production file deliberately fails
validation until `MTX_WEBRTCADDITIONALHOSTS` is set (`at least one between 'webrtcIPsFromInterfaces'
or 'webrtcAdditionalHosts' must be filled`). Unknown keys are rejected (`json: unknown field "…"`).

Suggested API environment variables (names are a proposal for Phase B):

| Variable | Dev value | Meaning |
|---|---|---|
| `MEDIAMTX_CONTROL_URL` | `http://127.0.0.1:9997` | Control API base URL |
| `MEDIAMTX_CONTROL_USER` / `MEDIAMTX_CONTROL_PASS` | `cctv-api` / (random) | Basic credentials the API sends to the Control API and accepts in its own hook for `action: "api"` |
| `MEDIAMTX_AUTH_HOOK_SECRET` | `dev-hook-secret` | password MediaMTX presents to the hook (user is `mediamtx`) |
| `STREAM_PUBLIC_URL` | `http://localhost:8889` | base of `StreamSession.whepUrl` (`{base}/{path}/whep`) |
| `STREAM_ICE_SERVERS` | `[]` | JSON for `StreamSession.iceServers` |

## 4. Auth hook

### 4.1 How MediaMTX calls it

`POST <authHTTPAddress>` with `Content-Type: application/json`, `User-Agent: Go-http-client/1.1`,
once per authorization decision. Two ways to authenticate the *caller* were tested:

| `authHTTPAddress` | What the API receives | Leak behaviour (observed) |
|---|---|---|
| `http://mediamtx:<secret>@127.0.0.1:4000/internal/mediamtx/auth` **(use this)** | `Authorization: Basic base64("mediamtx:<secret>")` | Hook timeout is logged as `Post "http://mediamtx:***@127.0.0.1:4010/internal/mediamtx/auth": context deadline exceeded`; `GET /v3/config/global/get` shows `http://<redacted>:<redacted>@…` |
| `http://127.0.0.1:4000/internal/mediamtx/auth?secret=<secret>` | secret in the query string | Hook timeout is logged **with the secret**: `Post "http://127.0.0.1:4010/internal/mediamtx/auth?secret=dev-hook-secret": context deadline exceeded`; `config/global/get` returns the URL unredacted |

The endpoint is internal: not under `/api/v1`, no cookie auth, no CSRF, never routed from the public
reverse proxy; compare the Basic password in constant time.

### 4.2 Request body (captured)

A real WHEP read by headless Edge (token redacted by the stub — length and hash prefix kept):

```json
{
  "ip": "127.0.0.1",
  "user": "",
  "password": "",
  "token": "<redacted:16 chars, sha256:df957975>",
  "action": "read",
  "path": "cam_0123456789abcdef0123456789abcdef",
  "protocol": "webrtc",
  "id": "5965ef97-fe14-408a-9073-a2f4500aa36c",
  "query": "",
  "userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0"
}
```

A Control API call made with `Authorization: Basic cctv-api:<pass>`:

```json
{ "ip": "127.0.0.1", "user": "cctv-api", "password": "<redacted:16 chars, sha256:ab6ec23e>", "token": "<redacted:16 chars, sha256:ab6ec23e>",
  "action": "api", "path": "", "protocol": "", "id": null, "query": "", "userAgent": "" }
```

Field facts (all observed):

| Field | Observed behaviour |
|---|---|
| `token` | The value of `Authorization: Bearer <token>`. **If the bearer value contains a colon it is split**: `Bearer viewer:abc` → `user:"viewer"`, `password:"abc"`, `token:"abc"`. With `Authorization: Basic u:p` → `user:"u"`, `password:"p"`, **`token:"p"`**. Tokens must therefore not contain `:` (base64url is fine). |
| `user`, `password` | Empty for a plain bearer token. |
| `query` | Raw query string of the WHEP URL (`…/whep?sid=sess_abc123` → `"sid=sess_abc123"`). A `?token=` query parameter is **not** promoted to `token` for WebRTC — it only appears here. Never accept tokens from `query`. |
| `action` | `read` (WHEP `POST`, also `GET /<path>/`), `publish` (WHIP `POST`), `api` (every Control API request). `playback`, `metrics`, `pprof` exist but their listeners are disabled. |
| `protocol` | `webrtc` for everything arriving on 8889; `""` for `api`. |
| `path` | The path name, no leading slash; `""` for `api`. |
| `id` | UUID of the WebRTC session being created — **the same value** as the `id` in `GET /v3/webrtc/sessions/list`, in `paths/get → readers[].id`, and in the `id` response header of the WHEP `POST`. `null` for `api` calls, for `GET /<path>/` (MediaMTX's built-in player page, `action:"read"`), for `GET /<path>/publish` (`action:"publish"`) and for a non-preflight `OPTIONS /<path>/whep` that carries an `Authorization` header (`action:"read"`). |
| `ip` | Client address as seen by MediaMTX (loopback here; behind a proxy see `webrtcTrustedProxies`, §15). |
| `userAgent` | Browser UA string; empty for `api`. |

When the hook is **not** called (observed): CORS preflight (`OPTIONS` with
`Access-Control-Request-Method`), `DELETE`/`PATCH` on a session URL, static `reader.js`/`publisher.js`,
and any request for a path name that is **not configured** (answered `400 … is not configured` before
authentication — see §12.4).

### 4.3 Decision rules the API must implement

Answer **2xx to allow, anything else to deny** (the stub answers `401`). The rules below are what
`stub-auth-server.mjs` implements and what every test in this document ran against:

1. Caller check: `Authorization: Basic mediamtx:<MEDIAMTX_AUTH_HOOK_SECRET>` else deny.
2. `action ∈ {api, metrics, pprof}`: allow only if `ip` is the gateway's own host/network **and**
   `user`/`password` equal the control credentials. Never allow these with a stream token.
3. Everything else must satisfy **all** of: `action === "read"`, `protocol === "webrtc"`, `id` is a
   non-empty UUID, `token` is non-empty and matches a stored stream session that is **unexpired**,
   **unrevoked**, and whose camera's gateway path **equals `path` exactly**.
   → on success, store `id` on the stream session (§8) and answer
   `200 {"expireAt":"<session expiresAt, RFC 3339>"}`.
4. Deny `publish` and any unknown action.

Requiring a non-null `id` blocks MediaMTX's built-in HTML player (`GET /<path>/`) and the
authenticated `OPTIONS` ICE-server discovery; neither is used by our client (verified: the browser
flow works with this rule, since the WHEP `POST` always carries an `id`).

Response body: keep it **empty or exactly `{"expireAt":…}`**. On a non-2xx answer MediaMTX writes
the body into its log (`WAR … failed to authenticate: server replied with code 500: {"error":"stub forced 500"}`).

### 4.4 Response → what happens (observed)

| Hook answer | Gateway behaviour | What the browser sees |
|---|---|---|
| `200`, body `{}` or `{"ok":true}` | session allowed, never expires on its own | `201 Created` |
| `200 {"expireAt":"2026-11-30T13:45:27.517Z"}` | session listed with `"expiresAt":"2026-11-30T13:45:27.517Z"`; at that instant log `closed: connection expired` (observed to the second) and the session disappears | `201`, then at expiry frames stop at once; `connectionState` → `disconnected` ≈5 s later, `failed` ≈10 s after that |
| `401` because **no credentials** were sent | — | `401` immediately (7 ms), `WWW-Authenticate: Basic realm="mediamtx"`, body `{"status":"error","error":"authentication error"}` |
| `401` with credentials present (unknown / expired / revoked / wrong-path token, publish) | log `WAR … failed to authenticate: server replied with code 401: {}` | `401` after an anti-brute-force pause (measured 0.04–3.8 s, typically ≈2–3 s), same body, no `WWW-Authenticate` |
| `500` | treated as deny | `401` (after ≈2 s) |
| no answer within **10 s** | treated as deny; logs the hook URL (see §4.1) | `401` after ≈11–12 s |
| hook slow (3 s) but `200` | allowed | `201`, WHEP `POST` simply takes 3 s longer |

Other observations:

* The hook is called **once per WHEP `POST`** and never again for that session. Without `expireAt` a
  viewer keeps watching after the token expired (verified: token TTL 6 s, still decoding at 15 s).
* **No lockout / result caching was observed**: 8 parallel + 3 sequential failures from one IP, then
  a valid request succeeded in 10 ms. Every request reaches the hook, so the API must be cheap and
  must rate-limit `POST /cameras/:id/stream-session` itself.
* The same token may be used for several WHEP sessions (two concurrent viewers with one token →
  two hook calls with different `id`s). Whether a token is single-use is purely an API decision.
* An API outage is indistinguishable from "denied" for the browser (`401`): the client's reaction to
  `401` is to ask the API for a new stream session, which then fails visibly.
* The MediaMTX docs for this version state that an invalid/past `expireAt` or invalid JSON makes the
  authentication fail — not tested here; send a valid future timestamp or no body.

## 5. Control API reference (what the API module calls)

Base URL `http://127.0.0.1:9997`. All responses are JSON. Errors are
`{"status":"error","error":"<text>"}` with 400/404/401.

### 5.1 Authentication of Control API calls

With `authMethod: http` and `authHTTPExclude: []`, each Control API request triggers a hook call
with `action: "api"` (re-entrant: API → MediaMTX → API hook → MediaMTX → API). The API sends
`Authorization: Basic cctv-api:<derived password>` — there are no `MEDIAMTX_CONTROL_*` settings; the
password is `HMAC-SHA256(MEDIAMTX_AUTH_SHARED_SECRET, "mediamtx-control-api/v1")` in hex (§17.2).

| Request | Result |
|---|---|
| no credentials | `401 {"status":"error","error":"authentication error"}`, `WWW-Authenticate: Basic realm="mediamtx"` |
| correct Basic credentials | `200` |
| alternative `authHTTPExclude: [{action: api}]` | Control API answers **without any credentials** to whoever reaches the port (verified via `PATCH /v3/config/global/patch`) — only acceptable if the port is truly loopback-only |

`GET /v3/info` → `200 {"version":"v1.21.4","started":"2026-11-30T19:07:33.8001533+05:30"}` is the
cheapest "gateway reachable + credentials valid" check (use for `/health/ready → streaming`).
Connection refused / timeout → `503 STREAMING_UNAVAILABLE` / `GATEWAY_UNAVAILABLE`.

### 5.2 Path configuration (camera provisioning)

Path names may contain only **alphanumeric characters, underscore, dot, minus, slash** (server
message). `cam_0123456789abcdef0123456789abcdef` is valid; a leading `~` makes the name a regular
expression — never build names from user input. Space, `:`, `@`, `%`, `+`, `$`, `?`, `#`, non-ASCII → `400`.

**Upsert (recommended): `POST /v3/config/paths/replace/{name}`** — creates the path or replaces it.

```http
POST /v3/config/paths/replace/cam_0123456789abcdef0123456789abcdef
Content-Type: application/json

{"source":"rtsp://camuser:campass-dev@127.0.0.1:8554/h264","sourceOnDemand":true,"rtspTransport":"tcp"}
```
```json
200 {"status":"ok"}
```

* Works on an unknown name (creates it) — verified.
* Fields you omit fall back to `pathDefaults`, so **always send the complete set**
  (`source`, `sourceOnDemand`, `rtspTransport`).
* Replacing with an **identical** body while a viewer is watching does not interrupt playback
  (frames 17 → 55, session kept) → safe for a periodic reconcile.
* Changing `source` drops the current viewers (path is recreated; sessions list goes to 0).

Other calls:

| Call | Success | Failure cases observed |
|---|---|---|
| `POST /v3/config/paths/add/{name}` | `200 {"status":"ok"}` | `400 {"error":"path already exists"}`; `400 {"error":"invalid path name '…': can contain only alphanumeric characters, underscore, dot, minus, slash"}`; `400 {"error":"json: unknown field \"bogusField\""}` |
| `PATCH /v3/config/paths/patch/{name}` (partial update) | `200 {"status":"ok"}`; identical values → no interruption; different `source` → viewers dropped | `404 {"error":"path not found"}` |
| `DELETE /v3/config/paths/delete/{name}` | `200 {"status":"ok"}`; all viewers of the path are dropped immediately | `404 {"error":"path not found"}` |
| `GET /v3/config/paths/get/{name}` | `200` full path config; `source` comes back as `rtsp://<redacted>:<redacted>@127.0.0.1:8554/h264` | `404 {"error":"path configuration not found"}` |
| `GET /v3/config/paths/list?itemsPerPage=2&page=0` | `200 {"itemCount":11,"pageCount":6,"items":[… 2 items …]}` (credentials redacted). Lists are paginated — always pass `itemsPerPage` and walk `pageCount`. | — |

**The credentials-in-error trap (observed):** if MediaMTX rejects the `source`, it echoes the full
URL *including the password* in the HTTP error body **and in its own log**:

```text
400 {"status":"error","error":"invalid source: 'ftp://user:secretpw@10.0.0.1/x'"}
400 {"status":"error","error":"'rtsp://user:secretpw@10.0.0.1:notaport/x' is not a valid URL"}
ERR [API] invalid source: 'ftp://user:secretpw@10.0.0.1/x'
```

Therefore the API must (a) build the URL itself from validated parts — scheme `rtsp`, host from
the SSRF-checked value, numeric port, path starting with `/`, `encodeURIComponent` on user and
password — so that MediaMTX never rejects it, and (b) never log or forward a Control API error body
of `add`/`replace`/`patch`. Percent-encoded credentials work (verified with the password
`p@ss#w&rd=1+x` → `rtsp://camuser2:p%40ss%23w%26rd%3D1%2Bx@…`), with Basic and with Digest cameras.

### 5.3 Path runtime state

`GET /v3/paths/get/{name}` (also `GET /v3/paths/list`, same item shape, paginated). While one
viewer is watching:

```json
{
  "name": "cam_00000000000000000000000000000001", "confName": "cam_00000000000000000000000000000001",
  "ready": true, "readyTime": "2026-11-30T19:11:22.8139423+05:30",
  "available": true, "availableTime": "2026-11-30T19:11:22.8139423+05:30",
  "online": true, "onlineTime": "2026-11-30T19:11:22.8139423+05:30",
  "source": { "type": "rtspSource", "id": "" },
  "tracks": ["H264"],
  "tracks2": [ { "codec": "H264", "codecProps": { "width": 640, "height": 360, "profile": "Baseline", "level": "2.2" } } ],
  "readers": [ { "type": "webRTCSession", "id": "5bbe7b3d-0040-4603-88f6-9c8a76ddae32" } ],
  "inboundBytes": 28875, "outboundBytes": 28875, "inboundFramesInError": 0, "bytesReceived": 28875, "bytesSent": 28875
}
```

* Use **`available`** (and `tracks2`). `ready`/`readyTime`/`tracks` are marked deprecated in the
  v1.21.4 OpenAPI file. **`online` is useless for health**: it was `true` (with
  `onlineTime: "0001-01-01T00:00:00Z"`) for idle paths and for sources in `error`.
* Other `tracks2` shapes seen: `{"codec":"H265","codecProps":{"width":640,"height":360,"profile":"Main","level":"2.1"}}`,
  `{"codec":"VP8","codecProps":null}`, `{"codec":"G711","codecProps":{"muLaw":false,"sampleRate":8000,"channelCount":1}}`.
* Unknown path → `404 {"status":"error","error":"path not found"}`.

`GET /v3/paths/static-sources/get/{name}` — **the only place the failure reason is exposed**:

```json
{ "created": "2026-11-30T19:11:19.6886818+05:30", "state": "running", "lastError": "", "type": "rtspSource",
  "typeSpecific": { "remoteAddr": "127.0.0.1:8554", "transport": "TCP", "inboundBytes": 101914, "inboundRTPPackets": 107,
    "inboundRTPPacketsLost": 0, "inboundRTPPacketsInError": 0, "inboundRTPPacketsJitter": 2.70, "inboundRTCPPackets": 1,
    "inboundRTCPPacketsInError": 0, "outboundBytes": 0, "outboundRTPPackets": 0, "outboundRTCPPackets": 0 } }
```

`state` ∈ `idle` (on-demand source not started), `running` (connecting **or** connected — combine
with `available`), `error` (`lastError` set; MediaMTX retries about every 5 s and `lastError` is
cleared while a retry is in flight, so poll until you catch `error`).

### 5.4 WebRTC sessions

`GET /v3/webrtc/sessions/list?itemsPerPage=100&page=0`:

```json
{ "itemCount": 1, "pageCount": 1, "items": [ {
  "id": "5bbe7b3d-0040-4603-88f6-9c8a76ddae32",
  "created": "2026-11-30T19:11:22.8027398+05:30", "remoteAddr": "127.0.0.1:58586",
  "peerConnectionEstablished": true,
  "localCandidate": "host/udp/192.168.0.101/8189", "remoteCandidate": "prflx/udp/192.168.0.101/64955",
  "state": "read", "path": "cam_00000000000000000000000000000001",
  "query": "", "user": "", "expiresAt": null,
  "userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0",
  "inboundBytes": 740, "inboundRTPPackets": 0, "inboundRTPPacketsLost": 0, "inboundRTPPacketsJitter": 0, "inboundRTCPPackets": 0,
  "outboundBytes": 29989, "outboundRTPPackets": 33, "outboundRTCPPackets": 1, "outboundFramesDiscarded": 0
} ] }
```

(Captured with a hook that sent no `expireAt` and a WHEP URL without query. In the run where the hook
answered `{"expireAt":…}` and the URL was `…/whep?sid=sess_abc123`, the same item showed
`"query":"sid=sess_abc123"` and `"expiresAt":"2026-11-30T13:45:27.517Z"`. `user` is empty for bearer
tokens. Seven deprecated counter aliases — `bytesReceived`, `bytesSent`, `rtpPackets*`, `rtcpPackets*` —
are omitted above.)

| Call | Result |
|---|---|
| `GET /v3/webrtc/sessions/get/{id}` | `200` one item / `404 {"error":"session not found"}` |
| **`POST /v3/webrtc/sessions/kick/{id}`** | `200 {"status":"ok"}` (6 ms); the session is gone from the list immediately |
| kick again / unknown id | `404 {"status":"error","error":"session not found"}` → treat as success |
| kick with a malformed id | `400 {"status":"error","error":"invalid UUID length: 10"}` |

## 6. Path lifecycle

* **Naming.** Use an opaque random name per camera, e.g. `cam_` + 32 hex chars, stored on the camera
  row. Do not derive it from anything guessable (§12.4).
* **Create/update** on camera create/enable/credential change: `POST …/paths/replace/{name}` with
  the full body. **Delete** on camera delete/disable: `DELETE …/paths/delete/{name}` — this alone
  ejects every viewer of that camera at once (observed: sessions → 0 immediately, config `404`,
  new WHEP → `400 … is not configured`).
* **Runtime paths are memory-only.** Verified twice: after a gateway **restart**
  `GET /v3/config/paths/list` is `{"itemCount":0,…}`; and after the YAML file was **edited**
  (`INF reloading configuration (file changed)`) all API-added paths were gone as well.
  The API therefore needs a reconciler: on start, when `GET /v3/info → started` changes, and
  periodically — list config paths, `replace` every enabled camera, `delete` unknown `cam_*` paths.
  An idempotent `replace` does not disturb viewers.
* **On-demand behaviour.** With `sourceOnDemand: true` the camera is contacted only while somebody
  watches. A never-watched path reports `available:false`, source `state:"idle"`, `lastError:""`;
  ≈10 s after the last viewer leaves (`sourceOnDemandCloseAfter`) it returns to exactly that state.
  Several viewers of one camera share **one** RTSP connection (verified: 2 viewers → 1 RTSP reader
  on the camera, 2 gateway sessions).

## 7. Health and connection-test mapping

Because an idle on-demand path says nothing about the camera, both `POST /cameras/:id/test-connection`
and the scheduled health check use a **temporary probe path** (never visible to browsers, never
given a token):

1. `POST /v3/config/paths/replace/test_<32 random hex>` with `{"source":…,"sourceOnDemand":false,"rtspTransport":…}` — MediaMTX connects immediately.
2. Poll `GET /v3/paths/get/{name}` and `GET /v3/paths/static-sources/get/{name}` every ≈250 ms until
   `available === true`, or source `state === "error"`, or 12 s have passed.
3. `DELETE /v3/config/paths/delete/{name}` in a `finally` (log line `[RTSP source] stopped: path is closing`).

`latencyMs` = time from step 1 to `available:true` (observed 50–300 ms against the local fake camera).
If the camera's live path already has `available:true`, report `ONLINE` without opening a second
RTSP connection (some cameras limit concurrent RTSP sessions).

| Observed in the Control API | Time to appear | `ConnectionTestResult.code` | `status` |
|---|---|---|---|
| `paths/get`: `available:true`, `tracks2` has a video codec in the supported set (H264) | 50–300 ms | `OK` | `ONLINE` |
| `available:true` but video codec not in the supported set (`H265`, `VP8`, …) or no video track | 50–300 ms | `UNSUPPORTED_CODEC` (policy decision made by the API from `tracks2`) | `ERROR` |
| source `state:"error"`, `lastError:"bad status code: 401 (Unauthorized)"` — wrong password, wrong user, or no credentials | 0.3–3.5 s | `AUTH_FAILED` | `ERROR` |
| `lastError:"bad status code: 404 (Not Found)"` — RTSP path exists on the device but has no stream | ≈0.1–0.3 s | `STREAM_NOT_FOUND` | `ERROR` |
| `lastError:"bad status code: 400 (Bad Request)"` — what MediaMTX-as-camera answers for a path it does not know at all | ≈0.3 s | `STREAM_NOT_FOUND` (suggested: treat 400/404 alike; other RTSP status codes → `UNKNOWN`) | `ERROR` |
| `lastError:"dial tcp 10.255.255.1:554: i/o timeout"` — host silently unreachable | **10 s** (state stays `running` until then) | `TIMEOUT` | `OFFLINE` |
| `lastError:"dial tcp 127.0.0.1:8555: connectex: No connection could be made because the target machine actively refused it."` — port closed (Windows wording) | ≈50 ms | `UNREACHABLE` | `OFFLINE` |
| `lastError:"dial tcp: lookup camera.invalid: no such host"` — DNS failure | ≈0.3 s | `UNREACHABLE` | `OFFLINE` |
| `lastError:"EOF"` — connected, but the peer is not an RTSP server / closed the connection | ≈0.3 s | `UNKNOWN` | `ERROR` |
| neither `available` nor `error` within the 12 s deadline | 12 s | `TIMEOUT` | `OFFLINE` |
| Control API connection refused / timeout / 401 | — | `GATEWAY_UNAVAILABLE` (HTTP 503 `STREAMING_UNAVAILABLE` on stream-session) | camera status unchanged |
| target rejected by the API's SSRF check — the gateway is never contacted | — | `TARGET_NOT_ALLOWED` | — |

Notes:

* Match `lastError` with **substring/regex tests** (`/status code: 401/`, `/status code: 40[04]/`,
  `/i\/o timeout/`, `/refused|no such host|unreachable|no route/`), not equality. The dial errors
  are operating-system strings: the wording above is from Windows; the Linux container will say
  `connect: connection refused` etc. — re-capture them in CI on Linux (§15).
* `lastError` contains camera `host:port`. Never return it to API clients; map it to the code and
  a fixed message.
* The test endpoint can legitimately take ≈10–12 s (`TIMEOUT`); callers need a ≥15 s client timeout.
* **Live path, viewer present:** source dies → `ERR [RTSP source] EOF`, the viewer's WebRTC
  session is closed by the gateway at once (`closed: terminated`), and within <2 s the path is back
  to `available:false`, `state:"idle"`, `lastError:""` — the reason is *not* retained. While a new
  viewer is waiting (up to 10 s) the source is `running`/`error` with the real `lastError`. So a
  `GATEWAY`-sourced health record can only be produced by polling during an attempt; otherwise rely
  on the probe path.

## 8. Sessions, expiry, revocation

> The real API does **not** store gateway session ids (steps 2, 4 and 6 below describe the
> stub-era design). It labels every viewer with `?sid=<stream session id>`, which the hook
> enforces, and finds the viewers to kick by path + `sid` — see §17.2.

**Mapping a gateway session to the stream session that authorized it** — verified identities:

```text
hook body "id"  ==  WHEP response header "id"  ==  /v3/webrtc/sessions/list items[].id  ==  paths/get readers[].id
```

Procedure:

1. `POST /cameras/:id/stream-session` → API stores `{ sessionId, tokenHash, gatewayPath, userId, expiresAt }`
   and returns `whepUrl = {STREAM_PUBLIC_URL}/{gatewayPath}/whep`, the token, `expiresAt`.
2. Hook (`action:"read"`): look the token up by hash, apply §4.3, **append the hook's `id` to the
   stream session's `gatewaySessionIds`** (a token can legitimately create more than one gateway
   session: retry after a failed ICE, two tabs), answer `200 {"expireAt": expiresAt}`.
3. **Expiry**: enforced by MediaMTX at `expireAt` (observed: `closed: connection expired`, to the second).
   Nothing to do; a periodic sweep (below) is only a safety net.
4. **Revocation** (`DELETE /stream-sessions/:id`, assignment removed, user disabled, permission
   change): mark the stream session revoked **first** (so a racing WHEP `POST` is denied by the hook),
   then `POST /v3/webrtc/sessions/kick/{id}` for each stored gateway id; `404 session not found` = already gone.
   Emit `stream.session_revoked` — the browser itself only notices after ≈5–7 s (§9.3).
5. **Camera deleted/disabled**: `DELETE …/paths/delete/{name}` drops all its viewers; no per-session kick needed.
6. **Sweep** (safety net, e.g. every 30 s and after an API restart): `GET /v3/webrtc/sessions/list`;
   kick every `state:"read"` item whose `id` is not attached to a live, unrevoked stream session.

Optional redundancy: put the public session id in the WHEP URL (`…/whep?sid=<sessionId>`); it is
delivered to the hook as `query` and stays visible in the session list as `query` (verified). It is
client-controlled, so use it for correlation/audit only, never for authorization.

Kick, as seen by the browser (Edge): `kick → 200` at t≈3.0 s; `framesDecoded` frozen from that
moment; `iceConnectionState`/`connectionState` → `disconnected` at t≈8.4 s. The kick runs ended
there; in the equivalent gateway-side closes that were watched longer (expiry, path deletion, camera
drop) `connectionState` went on to `failed` ≈10 s after `disconnected` while `iceConnectionState`
stayed `disconnected`. No `closed` state and no track `ended` event was ever delivered by the gateway.

## 9. WHEP in the browser

### 9.1 Wire behaviour (observed)

| Step | Request | Response |
|---|---|---|
| Preflight (automatic) | `OPTIONS /{path}/whep` + `Access-Control-Request-*` | `204`, `Access-Control-Allow-Origin: <origin>` **only if** the origin is in `webrtcAllowOrigins`, `Access-Control-Allow-Headers: Authorization, Content-Type, If-Match`, `Access-Control-Allow-Methods: OPTIONS, GET, POST, PATCH, DELETE`. Not authenticated. |
| Start | `POST /{path}/whep`, `Content-Type: application/sdp`, `Authorization: Bearer <token>`, body = SDP offer | `201 Created`, `Content-Type: application/sdp`, `Location: /{path}/whep/<secret uuid>` (path-absolute — resolve against `whepUrl`; this uuid is **not** the session id), `id: <session uuid>`, `ETag: *`, `Accept-Patch: application/trickle-ice-sdpfrag`; body = SDP answer. `Location` and `id` are readable from cross-origin `fetch`. |
| Stop | `DELETE {Location}` (no `Authorization` needed — the URL is the capability; verified with and without the header) | `200`; unknown session → `404 {"error":"session not found"}` |
| Trickle ICE (not used) | `PATCH {Location}` | advertised through `Accept-Patch`; **not exercised** — our client sends one complete offer instead |

Error responses of the `POST` (all JSON `{"status":"error","error":"…"}`):

| HTTP | `error` text | Cause | UI state |
|---|---|---|---|
| 401 | `authentication error` | missing / unknown / expired / revoked / wrong-camera token, hook down | `session expired` if `now ≥ expiresAt`, else `permission denied` |
| 400 | `codecs not supported by client` | the camera's video codec is not in the browser's offer (e.g. H.265 in Edge) | `unsupported codec` |
| 400 | `source of path '<name>' has timed out` | camera did not deliver a stream within 10 s (`sourceOnDemandStartTimeout`); the `POST` hangs for those 10 s | `offline` |
| 400 | `path '<name>' is not configured` | camera deleted/disabled, or gateway restarted and not yet re-provisioned | `offline` |
| 400 | `SetRemoteDescription called with no ice-ufrag` (etc.) | malformed offer | bug |
| *(fetch throws)* | — | gateway unreachable, TLS error, or origin not in `webrtcAllowOrigins` (`No 'Access-Control-Allow-Origin' header…`) | `offline` |

Timings on this machine: offer created → `201` answer in 0.2–0.6 s (includes ICE gathering and the
on-demand RTSP connect); first frame presented 1.3–4.6 s after the page started (the test stream has a
2 s GOP — the viewer waits for the next key frame, so camera GOP length directly sets start-up delay).

### 9.2 Minimal client (TypeScript)

This exact code was type-stripped (Node `stripTypeScriptTypes`) and run in Edge 158 and Chrome 158
against the gateway; observed state sequences are listed below it. One branch is **not** verified:
"connected but no frame decoded within 10 s".

```ts
// Minimal WHEP live-view client for the CCTV CRM admin panel (browser, no dependencies).
// Verified against MediaMTX v1.21.4 in Edge 158 and Chrome 158.
export type LiveState = "loading" | "live" | "offline" | "permission_denied" | "unsupported_codec" | "session_expired";
export interface StreamSession { sessionId: string; whepUrl: string; token: string; expiresAt: string; iceServers: RTCIceServer[] }
export interface WhepPlayer { stop(): Promise<void> }

/** Plays one stream session into `video`. `onState` receives every UI state change; all states except
 *  "loading" and "live" are terminal (the player has already torn itself down). */
export async function playWhep(video: HTMLVideoElement, s: StreamSession, onState: (state: LiveState, detail?: string) => void): Promise<WhepPlayer> {
  const pc = new RTCPeerConnection({ iceServers: s.iceServers });
  const expired = () => Date.now() >= Date.parse(s.expiresAt);
  let sessionUrl: string | null = null;
  let stopped = false;

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    clearTimeout(expiryTimer);
    clearTimeout(firstFrameTimer);
    pc.close();
    video.srcObject = null;
    // The Location URL is the capability: no Authorization header needed. Ignore errors (session may already be gone).
    if (sessionUrl) await fetch(sessionUrl, { method: "DELETE" }).catch(() => undefined);
  };
  const end = (state: LiveState, detail?: string): void => {
    if (stopped) return;
    void stop();
    onState(state, detail);
  };
  // The gateway closes the session at expiresAt by itself; tell the user immediately instead of
  // waiting ~5 s for ICE to notice. Renewal = request a new stream session ~30 s earlier and play that.
  const expiryTimer = setTimeout(() => end("session_expired"), Math.max(0, Date.parse(s.expiresAt) - Date.now()));
  let firstFrameTimer: ReturnType<typeof setTimeout> | undefined;

  onState("loading");
  pc.addTransceiver("video", { direction: "recvonly" }); // video ONLY: without an audio m-line the gateway sends no audio
  pc.ontrack = (e) => { video.srcObject = e.streams[0] ?? new MediaStream([e.track]); };
  video.addEventListener("playing", () => { clearTimeout(firstFrameTimer); if (!stopped) onState("live"); }, { once: true });
  pc.onconnectionstatechange = () => {
    // Kick / revocation / camera drop: frames stop at once, "disconnected" follows ~5 s later, "failed" ~10 s after that.
    if (pc.connectionState === "disconnected" || pc.connectionState === "failed") end(expired() ? "session_expired" : "offline", pc.connectionState);
    if (pc.connectionState === "connected") firstFrameTimer = setTimeout(() => end("unsupported_codec", "connected but no frame decoded"), 10_000);
  };

  try {
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise<void>((resolve) => { // non-trickle ICE: wait (max 1.5 s) so the offer carries our candidates
      if (pc.iceGatheringState === "complete") return resolve();
      const t = setTimeout(resolve, 1500);
      pc.addEventListener("icegatheringstatechange", () => { if (pc.iceGatheringState === "complete") { clearTimeout(t); resolve(); } });
    });
    let res: Response;
    try {
      res = await fetch(s.whepUrl, {
        method: "POST",
        headers: { "Content-Type": "application/sdp", Authorization: `Bearer ${s.token}` },
        body: pc.localDescription!.sdp,
        signal: AbortSignal.timeout(20_000), // the gateway itself answers within ~10 s when the camera does not respond
      });
    } catch {
      end("offline", "gateway unreachable (network, CORS or TLS)");
      return { stop };
    }
    if (res.status === 401) { // identical for missing / unknown / revoked / expired / wrong-camera tokens
      end(expired() ? "session_expired" : "permission_denied");
      return { stop };
    }
    if (!res.ok) { // 400 {"status":"error","error":"..."}
      const message = await res.json().then((j) => String(j?.error ?? ""), () => "");
      end(/codecs not supported by client/i.test(message) ? "unsupported_codec" : "offline", message);
      return { stop };
    }
    const answer = await res.text();
    const location = new URL(res.headers.get("Location") ?? "", s.whepUrl).toString();
    if (stopped) { // stop() raced the POST: the gateway session exists, remove it
      await fetch(location, { method: "DELETE" }).catch(() => undefined);
      return { stop };
    }
    sessionUrl = location;
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
  } catch (err) {
    end("offline", err instanceof Error ? err.message : String(err));
  }
  return { stop };
}
```

The `<video>` element must be `autoplay muted playsinline`.

Observed state sequences (durations measured from the `loading` callback; Edge / Chrome):

| Scenario | States |
|---|---|
| valid session, then `stop()` | `loading` → `live` (1.1 s / 1.3 s); after `stop()` the gateway session count went 1 → 0 |
| unknown token | `loading` → `permission_denied` (2.9 s / 1.4 s — the gateway's failure pause) |
| token of another camera | `loading` → `permission_denied` (2.6 s / 0.3 s) |
| session already past `expiresAt` | `loading` → `session_expired` (immediately, no request sent) |
| H.265 camera | Edge: `loading` → `unsupported_codec` (0.2 s, detail `codecs not supported by client`); Chrome: `loading` → `live` |
| camera has no stream (RTSP 404) | `loading` → `offline` (10.2 s, detail `source of path '…' has timed out`) |
| live, token issued with an 8 s TTL | `loading` → `live` → `session_expired` at `expiresAt`; gateway session count afterwards 0 |
| live, then kicked through the Control API | `loading` → `live` → `offline` (detail `disconnected`) ≈6–7 s after the kick |
| gateway not listening | `loading` → `offline` (0.15 s) |

### 9.3 Guidance for the panel

* A kick looks like `offline` to the player for ≈5–7 s; show "session revoked" from the
  `stream.session_revoked` socket event, which arrives first.
* Renewal: `expiresAt − 30 s` → request a new stream session → start a second `playWhep` on a hidden
  `<video>` → swap when it reports `live` → `stop()` the old one. A new WHEP session is a full
  renegotiation (≈1–3 s to first frame here).
* `disconnected` is treated as terminal for simplicity; the caller may retry once with the same
  session if `expiresAt` is still in the future (the token is reusable until then).
* After a camera drop the gateway closes the viewer's session — the stream does **not** resume on
  its own; the caller must start a new WHEP session (retry with back-off; each attempt blocks up to 10 s).
* CSP: `connect-src` must include the stream origin. WebRTC media itself is not covered by CSP.

## 10. Codec compatibility matrix (observed)

Fake camera streams, 640×360@15, no B-frames. "live" = `connected` + `framesDecoded` rising + `videoWidth=640`.

| Camera stream (`tracks2`) | Edge 158 (headless; H.265 also headed) | Chrome 158 (headless; H.265 also headed) | Playwright Chromium 159 (headless shell) |
|---|---|---|---|
| H.264 Baseline L2.2 | live (`video/H264`, `profile-level-id=42e01f`) | live | **live** (the bundled build did decode H.264 here) |
| VP8 | live (`video/VP8`) | live | live |
| H.265 Main L2.1 | **`400 codecs not supported by client`** — the offer contains VP8/VP9/H264/AV1 only | **live** (`video/H265`; Chrome's offer includes H265 on this machine) | `400 codecs not supported by client` |
| H.264 + G.711 A-law, video-only offer | live, **no audio** (answer has one `m=video`, 0 audio tracks) | same | same |
| H.264 + G.711 A-law, offer with an extra `recvonly` audio transceiver | live, **audio received** (`audio/PCMA`, bytes flowing) | same | same |

Consequences: H.264 without B-frames is the only codec to promise. H.265 support depends on browser
*and* GPU, so the API should report `UNSUPPORTED_CODEC` for H.265 cameras at test-connection time and
the panel must handle the `400` at play time. There is no transcoding in the gateway.

ICE: the selected candidate pair was UDP to the gateway's fixed port in every normal run
(`host/udp → host/udp:8189` with all interfaces advertised, `prflx/udp → host/udp:8189` with the
loopback-only dev config). With UDP disabled on the gateway (`webrtcLocalUDPAddress: ""`,
`webrtcLocalTCPAddress: 127.0.0.1:8189`) Edge connected over **ICE-TCP**
(`prflx/tcp → host/tcp:8189`) and played normally.

## 11. Audio

v1.21.4 has **no** path option to drop a source's audio track (checked every key returned by
`GET /v3/config/paths/get`). What decides whether audio flows is the *client's offer* (table above):
our client offers video only and receives none, but a modified client holding a valid token can add
an audio transceiver and will receive the camera's audio (G.711 is a native WebRTC codec).

So "audio is always disabled" cannot be guaranteed by the gateway configuration alone. Options, in
order of preference: (1) disable audio in the camera's stream profile during onboarding — and have
test-connection flag any non-video track in `tracks2` (e.g. `G711`, `MPEG4Audio`, `Opus`) so admins
see it; (2) accept the residual risk explicitly; (3) put an audio-stripping remux
(`ffmpeg -c:v copy -an`) in front of the gateway for cameras that cannot disable audio — this needs an
RTSP listener and ffmpeg in the gateway image and was not built here.

## 12. Secrets, credentials and logs

### 12.1 Camera credentials — where they were looked for

| Place | Result |
|---|---|
| Everything fetchable on **8889** for a path with a valid token (`/{p}`, `/{p}/`, `/whep`, `/whip`, `reader.js`, `publisher.js`, `/publish`, headers, SDP answer) | no credentials, no `rtsp://`, no camera host/port. The SDP answer contains only the gateway's ICE addresses, `H264/90000`, `a=msid:mediamtx video`. |
| Control API `config/paths/get`, `config/paths/list` | `rtsp://<redacted>:<redacted>@host:port/path` — password never returned (host and RTSP path are) |
| Control API `config/global/get` | hook URL userinfo redacted; a `?secret=` query is **not** redacted |
| Control API **error bodies** of `add`/`replace`/`patch` | **full URL with password** when the source is rejected (§5.2) |
| Gateway log, `info` | never for accepted sources (0 hits across all runs). `ERR [API] invalid source: '…'` **does** contain the password for a *rejected* source. Source errors contain camera `host:port`. |
| Gateway log, `debug` | RTSP requests are dumped with `Authorization: <redacted>` and the URL without userinfo (`DESCRIBE rtsp://127.0.0.1:8554/h264`); no viewer tokens, no control password |
| After `DELETE …/paths/delete/{name}` | config `404`, path `404`, static source `404`; nothing about the camera remains in the runtime config |

Keeping credentials out of logs: `logLevel: info`, validate/construct the RTSP URL in the API so
MediaMTX never rejects it, keep hook response bodies empty, use the userinfo form for the hook secret,
and treat gateway logs as internal (they contain camera IPs).

### 12.2 Stream tokens

Opaque, ≥128 bits of randomness, base64url (no `:`), stored hashed, sent only in the
`Authorization` header. Not seen in any gateway log line, including `debug`.

### 12.3 What 8889 exposes without a token

`OPTIONS` preflight (204), `GET /{path}` → `302` to `/{path}/`, `GET /{path}/reader.js` and
`publisher.js` (static MediaMTX scripts), `GET /` → `404`, `DELETE`/`PATCH` of an unknown session
→ `404`. `GET /{path}/` (player page) and `GET /{path}/publish` go through the hook and get `401`
(with the §4.3 rules they are denied even with a valid token, because `id` is `null`).

### 12.4 Path-existence oracle

For a path that is not configured the gateway answers `400 path '…' is not configured` **without
calling the hook**, while a configured path answers `401`. Anyone who can reach 8889 can therefore
test whether a path *name* exists — hence opaque 128-bit names. Knowing a name grants nothing.

## 13. Production network notes

| Port | Proto | Expose to | Notes |
|---|---|---|---|
| 443 → 8889 | TCP | browsers, through the reverse proxy | WHEP signalling. Terminate TLS in the proxy (`https://stream.example.com` → `http://gateway:8889`). Serve the gateway at the **root** of its host name: `Location` is path-absolute (`/{path}/whep/{uuid}`). Forward `OPTIONS/POST/DELETE/PATCH`; no WebSocket; give `POST` a ≥15 s timeout (it blocks up to 10 s for an offline camera). Do not publish 8889 itself. |
| 8189 | UDP | browsers, directly (not through the HTTP proxy) | ICE UDP mux — all media. Must be reachable at an address listed in `webrtcAdditionalHosts`. |
| 8189 | TCP | browsers, directly | ICE-TCP fallback for networks without UDP. |
| 9997 | TCP | **API only** | Control API: receives camera credentials, can kick and reconfigure. Loopback or a private network; no port mapping, no ingress. |
| 554/8554… | TCP | outbound, gateway → camera VLAN/VPN only | The gateway has no RTSP listener. Camera networks must not be reachable from browsers. |
| 4000 `/internal/mediamtx/auth` | TCP | **gateway only** | Not routed by the public proxy. |

* **ICE addresses.** `webrtcIPsFromInterfaces: true` puts every interface address of the host into
  the SDP answer (here `192.168.0.101` and `127.0.0.1`) — viewers would learn internal addresses.
  Production uses `false` plus `webrtcAdditionalHosts` = the public IP(s)/DNS name(s); verified
  locally that then only the listed host appears (`host/udp/127.0.0.1/8189`, `host/tcp/127.0.0.1/8189`).
  In a container, map `8189/udp` and `8189/tcp` 1:1.
* **STUN/TURN.** Not needed when 8189 is reachable: the gateway advertises a fixed host candidate and
  learns the browser's address from its connectivity check (observed remote candidate type `prflx`),
  so `StreamSession.iceServers` can be `[]`. TURN is only for viewers whose firewall blocks 8189 on
  both UDP and TCP; then add it to `webrtcICEServers2` and return matching short-lived credentials
  in `iceServers`.
* **CORS** is the gateway's `webrtcAllowOrigins` (exact origins, never `*`). A wrong origin fails
  in the browser as a generic `Failed to fetch`.
* **HTTPS + private gateway IP = browser prompt.** Chromium's Local Network Access check blocked a
  request from a page it considered public to a loopback gateway
  (`Permission was denied for this request to access the loopback address space`) until the
  `local-network-access` permission was granted; a non-secure public origin was blocked outright.
  If the panel is served from a public origin while `stream.…` resolves to a private address,
  users will get a permission prompt (or a block). Give the gateway a publicly-routable name, or
  serve the panel from the same private network.
* **Mixed content.** An `https://` panel cannot call an `http://` WHEP URL: TLS in front of 8889 is mandatory.
* **Gateway restart = all cameras gone** until the API reconciles (§6). Monitor `GET /v3/info`.
* **Scaling.** One RTSP pull per watched camera, fan-out to N viewers. No transcoding, so CPU cost is small.
* Patch level: follow MediaMTX releases; re-run `smoke.ps1` and re-check §4.2/§5 on every upgrade.

## 14. Fake camera and CI

`docker/mediamtx/fake-camera.yml` + `start-fake-camera.ps1`: RTSP on `127.0.0.1:8554` (TCP only,
Basic and Digest), Control API on `127.0.0.1:9996` (used only to wait for the publishers).

| URL | Content | Use |
|---|---|---|
| `rtsp://camuser:campass-dev@127.0.0.1:8554/h264` | H.264 Baseline, no B-frames, no audio | happy path |
| `…/h265` | H.265 Main | `UNSUPPORTED_CODEC`, browser `400` |
| `…/vp8` | VP8 | "other codec" that browsers do play |
| `…/h264-audio` | H.264 + G.711 A-law | audio policy tests |
| `…/nosignal` | configured, never published → RTSP `404` | `STREAM_NOT_FOUND`, browser `offline` after 10 s |
| `…/anything-else` | not configured → RTSP `400` | `STREAM_NOT_FOUND` (400 flavour) |
| `rtsp://camuser:WRONG@…/h264`, `rtsp://127.0.0.1:8554/h264` | → RTSP `401` | `AUTH_FAILED` |
| `rtsp://camuser2:p%40ss%23w%26rd%3D1%2Bx@127.0.0.1:8554/h264` | password `p@ss#w&rd=1+x` | URL-encoding regression |
| `rtsp://camuser:campass-dev@127.0.0.1:8555/h264` | nothing listens | `UNREACHABLE` |
| `rtsp://camuser:campass-dev@10.255.255.1:554/h264` | black hole | `TIMEOUT` (10 s) |

`start-fake-camera.ps1 -ExtraEnv @{ MTX_RTSPAUTHMETHODS = 'digest' }` makes it Digest-only (gateway
pull verified). `stop-fake-camera.ps1 -PublishersOnly [-Streams h264]` simulates "camera reachable,
video gone"; `stop-fake-camera.ps1` simulates "camera off". MediaMTX's own user database only accepts
`A-Z a-z 0-9 !$()*+.;<=>[]^_-,@#&` in credentials, which limits the fixture password.

Note for API tests: the fake camera is on loopback, which the SSRF rule (`CAMERA_ALLOWED_CIDRS`)
rejects by design — test configuration must allow `127.0.0.1/32` explicitly.

Camera offline while watching (observed): publisher stopped at t≈4.4 s → gateway log
`[RTSP source] EOF`, session `closed: terminated`; browser frames frozen, `disconnected` at t≈11.8 s,
`failed` at t≈21.8 s; a new viewer during the outage gets `400 … has timed out` after 10.0 s; after
the publisher is back a **new** WHEP session plays within ≈2 s. The old session never recovers.

## 15. Not verified here

* **Real camera / NVR hardware** (Hikvision, Dahua, ONVIF devices): vendor RTSP quirks, their exact
  status codes for a wrong channel, session limits, keep-alive behaviour, H.264 High profile,
  **B-frames**, "smart codec" modes (H.264+/H.265+), variable GOP, sub-stream vs main-stream.
* **RTSP over UDP** (`rtspTransport: udp`) and RTSPS sources — only TCP was exercised.
* **Linux / Docker**: the official image, the Linux wording of dial errors in `lastError`
  (`connection refused`, `no route to host`, …), container networking of 8189, compose wiring.
  Only the Windows amd64 binary was run.
* **External-network ICE**: NAT, corporate firewalls, real public IP in `webrtcAdditionalHosts`,
  DNS names as additional hosts (an unresolvable test name produced no candidate), STUN/TURN,
  `webrtcICEServers2`. All connectivity tests were loopback/LAN on one machine. ICE-TCP was proven
  only with UDP disabled on the gateway, not with a UDP-blocking firewall.
* **TLS / reverse proxy** in front of 8889, `webrtcTrustedProxies` (real client IP in the hook's
  `ip`), `webrtcEncryption`, HTTP/2 or HTTP/3 fronting.
* **Firefox and Safari** (desktop and mobile), any mobile browser. H.265 on other GPUs/OSes.
* The real API **is** verified against the real gateway (§17) — on one Windows machine, one API
  instance, loopback only. Not verified for it: several API instances behind a load balancer (the
  realtime hub, the access events and the sign-out link of §17.3 are per process; Redis-backed
  rate limits), the production image, and the API behind the TLS reverse proxy.
* Hook edge cases taken from the MediaMTX docs but not executed: past/invalid `expireAt`, invalid JSON body.
* Load: many cameras/viewers, hook latency under load, Control API pagination beyond a dozen items,
  long-running sessions (hours), memory growth.
* The client branch "connected but no frame decoded within 10 s → unsupported codec".
* `maxReaders`, metrics endpoint, structured-log ingestion (only confirmed that JSON lines are emitted).

## 16. Feedback on API-CONTRACT.md §8

1. **Hook endpoint is missing from the contract.** Add an internal (non-`/api/v1`) route
   `POST /internal/mediamtx/auth`, authenticated with HTTP Basic `mediamtx:<secret>`, exempt from
   cookie auth/CSRF, answering `200 {"expireAt": …}` or `401` with an empty body, within well under 10 s.
2. **"Audio is always disabled"** is not enforceable by the gateway (§11). Reword to "the web client
   never requests audio; cameras must have audio disabled in the stream profile", and/or let
   `ConnectionTestResult` warn when the stream carries an audio track.
3. **Expiry**: "expired/revoked sessions are kicked by the API" → expiry is enforced by the gateway
   through `expireAt`; the API kicks only for revocation. No shape change.
4. **Token format**: state that `token` is opaque and contains no `:` (MediaMTX would split it).
5. **`test-connection` latency**: it can take ≈12 s (`TIMEOUT`) — document it so the panel uses a
   ≥15 s timeout; `code` mapping per §7. All nine codes are producible; `UNSUPPORTED_CODEC` is an API
   policy on `tracks2`, and whether H.265 counts as unsupported should be stated (recommended: yes).
6. **Input validation for `host` / `port` / `rtspPath`**: must be strict (MediaMTX echoes and logs
   rejected URLs with the password, §5.2). Suggest: `rtspPath` starts with `/`, printable ASCII
   without whitespace; `username`/`password` arbitrary (percent-encoded by the API).
7. **`whepUrl` / `Location`**: mention that `Location` is relative to the gateway origin and that
   `DELETE` needs no `Authorization`.
8. **Playback states**: the gateway answers `401` identically for expired / revoked / unknown /
   wrong-camera tokens — the client distinguishes "session expired" only by `expiresAt`; "revoked"
   only via `stream.session_revoked`. "Offline" may take 10 s to surface. Worth a sentence each.
9. **`iceServers`** may legitimately be `[]`.
10. **Session lifetime**: with a 300 s TTL every viewer renegotiates every ≈4.5 minutes (≈1–3 s
    make-before-break). Since revocation is enforced by kick regardless of TTL, a longer default
    (e.g. 15–30 min) would reduce churn — a product/security decision, not a technical constraint.
11. `Camera.connection.transport: "UDP"` is accepted by the gateway config but was not tested.

## 17. The real API: what was built and where it differs

Code: `src/modules/cameras`, `src/modules/streaming`, `src/integrations/streaming`,
`src/jobs/camera-jobs.ts`. Settings: `STREAMING_ENABLED`, `MEDIAMTX_CONTROL_URL`,
`MEDIAMTX_WEBRTC_PUBLIC_URL`, `MEDIAMTX_AUTH_SHARED_SECRET`, `STREAM_SESSION_TTL_SECONDS` (30–3600,
default 300), `CAMERA_ALLOWED_CIDRS`, `CAMERA_HEALTH_INTERVAL_SECONDS`, `WEBRTC_ICE_SERVERS`.

### 17.1 What runs

| Piece | Behaviour |
|---|---|
| Registry | `POST/PATCH/DELETE /cameras` store the row and the sealed secret, answer at once (`PENDING`), and provision in the background: SSRF check → `paths/replace` with the **resolved IP literal** → first health check → `ONLINE` / `OFFLINE` / `ERROR`. |
| Reconciler | Every 30 s and when the gateway's `started` time changes: every enabled camera has its path, every `cam_*` path has a camera. After a gateway restart the paths are back without an API restart (measured: 8 of 8 paths in ≈6 s). |
| Health job | Every `CAMERA_HEALTH_INTERVAL_SECONDS`: a brief pull per provisioned camera, mapped per §7; skipped entirely while the gateway is unreachable (statuses are not turned into `OFFLINE` by a gateway outage). |
| `test-connection` | A throw-away `test_*` path (never `cam_*`), codes per §7, ≈10–12 s worst case (`TIMEOUT`), 10/min per user. |
| Stream sessions | Opaque base64url token (32 random bytes; only its SHA-256 is stored), `whepUrl = {MEDIAMTX_WEBRTC_PUBLIC_URL}/{cam_<32hex>}/whep?sid=<sessionId>`. |
| Hook | `POST /internal/mediamtx/auth`, rules of §4.3 plus those of §17.2; `401` with an **empty body** for every denial. |
| Sweep | Every 30 s: marks expired rows, deletes rows 7 days past expiry, kicks every gateway viewer on a `cam_*` path that no live stream session accounts for. |
| Gateway down | `503 STREAMING_UNAVAILABLE` for stream sessions, `GATEWAY_UNAVAILABLE` for `test-connection`, `/health/ready` stays `200` with `streaming: "degraded"`; camera CRUD and everything else (attendance included) keep working. |

### 17.2 Differences from the stub-era notes

1. **Viewer ↔ stream session mapping (§8).** There is no `gatewaySessionIds` column and none is
   needed. The session id travels in the WHEP URL (`?sid=`); the hook **denies** a read whose
   `query` does not carry the `sid` of the token's own session, so every viewer the gateway holds
   is labelled. Revocation lists `/v3/webrtc/sessions/list` and kicks the items whose **path and
   `sid`** belong to the revoked session — it works after an API restart and from any instance.
   (`sid` is still not an authorization input: the token is; `sid` only has to match it.)
2. **Control API credentials (§5.1).** User `cctv-api`, password derived from the hook secret
   (`HMAC-SHA256(secret, "mediamtx-control-api/v1")`, hex). One secret to deploy; the hook accepts
   exactly that pair for `action: "api"` and nothing else.
3. **The hook re-checks the present on every call:** session not expired/revoked, camera not
   deleted or `DISABLED`, path equals the camera's path, user and organization `ACTIVE`, and the
   user still has `cameras:view_live` on that camera. Nothing is cached.
4. **A disabled or deleted camera has no path:** `paths/delete` drops its viewers; a new WHEP with
   an old token gets `400 path … is not configured` (not `401`) until the camera is enabled again,
   and then `401` because the session was revoked.
5. **`Camera.canViewLive` is `false` for a `DISABLED` camera** (for everyone). The panel keeps a
   tile that was on screen when its camera was disabled and shows "Camera disabled".
6. **Revocation reasons** (`stream.session_revoked.reason`, `stream_sessions.revoked_reason`):
   `revoked_by_user`, `revoked_by_admin`, `camera_disabled`, `camera_deleted`, `camera_moved`,
   `assignment_removed`, `user_disabled`, `permissions_changed`, `sessions_revoked`,
   `password_reset`, `signed_out`; the sweep writes `expired`.
7. **Health results are applied with a guarded write and retried** when the camera status moved
   in between (a manual test racing the first scheduled check used to lose its history row).
8. **No columns for some facts** — none was added (no migration): `connection.hasCredentials` is a
   marker prefix on the sealed secret; gateway session ids are not stored (item 1); the login
   session that asked for a stream session is remembered in process only (§17.3).

### 17.3 Security rules added after the independent review (findings C-01 … C-07)

| Finding | Rule | Where |
|---|---|---|
| C-01 | A stored camera login is never sent to another host. `PATCH` that changes `host` on a camera with a stored login must carry `username` **and** `password` (a value, or `null` for none); otherwise `422` naming both fields. Port, transport and path changes keep the login (same device). | `cameras.service.ts` |
| C-02 | A stream session ends with the login session that asked for it: sign-out, a password change that signs other devices out and refresh-token reuse revoke it (`signed_out`), kick its viewer and close the hook. The link is in process memory; a stream session whose issuer is unknown (after a restart, on another instance) is ended by **any** sign-out of that user — it fails closed. | `stream-sessions.service.ts`, `auth.service.ts` |
| C-03 | Production refuses a `CAMERA_ALLOWED_CIDRS` entry ending in `/0`. | `config/env.ts` |
| C-04 | Production refuses a non-`https` `MEDIAMTX_WEBRTC_PUBLIC_URL` while streaming is enabled (browsers send the stream token there). Only a loopback URL (`localhost`, `127.0.0.1`, `[::1]`) may be plain http. | `config/env.ts` |
| C-05 | IPv6 targets that stand for an IPv4 destination — NAT64 `64:ff9b::/96` and `64:ff9b:1::/48`, 6to4 `2002::/16`, Teredo `2001::/32`, IPv4-compatible `::/96` — must pass the rules both as IPv6 and as the embedded IPv4. | `target-policy.ts` |
| C-07 | A `PATCH` that carries any connection field (`host`, `port`, `transport`, `rtspPath`, `username`, `password`) makes the gateway probe the new target, so it spends the `test-connection` budget: 10 per minute per user, shared; then `429`. Metadata edits and enable/disable are not counted. | `cameras.routes.ts` |

Each has a regular test with the in-memory gateway (`tests/integration/cameras.test.ts`,
`tests/integration/stream-sessions.test.ts`, `tests/unit/streaming-config.test.ts`,
`tests/unit/streaming-target-policy.test.ts`); the reviewer's own tests are in `tests/security`
(`SECURITY_FINDINGS=1` runs the finding assertions).

### 17.4 The real-gateway suite (`npm run test:streaming`, `scripts/streaming/smoke-api.ps1`)

28 tests, ≈5–6 minutes, Windows + Edge. It starts the stack itself (`start-stack.ps1`), uses the lab
database `cctv_crm_cam_e2e`, removes what it created, and writes what it observed to
`real-gateway-evidence.json`. It proves, with API-issued tokens against the real gateway:

* register → provisioning creates the path → the health job reports `ONLINE`;
* `test-connection`: `OK` for H.264 and VP8, `UNREACHABLE`, `AUTH_FAILED`, `STREAM_NOT_FOUND`,
  `UNSUPPORTED_CODEC` (H.265), `TIMEOUT`;
* stream session → the gateway calls the real hook → Edge decodes frames (`connected`,
  `framesDecoded > 0`, `videoWidth > 0`); the gateway viewer carries `sid` and the session's `expiresAt`;
* a token for camera A is refused for camera B (`401`);
* `DELETE /stream-sessions/:id` and every revocation trigger — camera disabled, camera deleted,
  assignment removed, user disabled, sign-out, role changed — kick a viewer whose frame counter was
  advancing (gone from the gateway within ≈60–300 ms, frames stall), and a new WHEP with the old
  token is refused;
* a 30 s `STREAM_SESSION_TTL_SECONDS`: the gateway closes the viewer at `expireAt` (≈0.1 s after);
* gateway restarted → paths re-created by the reconciler, same API process;
* gateway stopped → `503 STREAMING_UNAVAILABLE`, camera CRUD and an attendance check-out still work;
* no RTSP URL, camera password, RTSP path or stream token in the API log at `debug`, in any API
  response, realtime payload, audit row or health event, or in the gateway log.

The fake camera's ffmpeg publishers are not supervised: after the machine slept, a publisher may be
gone (`Broken pipe`) and its camera reads `ERROR`. `start-fake-camera.ps1` starts whatever is missing.

### 17.5 Through the admin panel (`cctv-admin-panel/tests/e2e/camera-real`)

`node tests/e2e/camera-real/run.mjs` starts this stack, runs the Playwright suite (Edge, web dev
server on :5174 against this API on :4100, no mock API) and stops the stack. The tests are skipped
unless the stack is up and are not collected by the panel's other suites. They prove in a real
browser: registration and connection test through the form, credentials never shown back, camera
scope for an operator, a tile with real decoded frames and no audio, focus/full screen, camera
offline and recovery, revocation and "camera disabled" arriving over the realtime channel without
a reload, make-before-break session renewal with a 30 s lifetime, VP8, the unsupported-format state
for H.265, and the 403 page for a user without camera permissions.

Browser → API is cross-origin in development (`http://localhost:5174` → `http://localhost:4100`):
the API must list the web origin in `APP_ORIGIN` (CORS with credentials, CSRF origin check) and the
gateway must allow it for WHEP (`-WebOrigins` of `start-stack.ps1` sets both).
