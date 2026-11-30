#!/usr/bin/env node
// Stub of the API's MediaMTX auth hook, for the streaming lab / smoke tests ONLY.
// Dependency-free (Node >= 18). It stands in for
//   POST /internal/mediamtx/auth
// and implements the same decision rules the real API module must implement
// (see docs/STREAMING.md, "Auth hook"). It never listens on anything but loopback.
//
// MediaMTX authenticates itself to the hook in one of two ways (both verified on v1.21.4):
//   * recommended: authHTTPAddress = http://mediamtx:<secret>@127.0.0.1:4000/internal/mediamtx/auth
//       -> the hook receives "Authorization: Basic base64(mediamtx:<secret>)"; MediaMTX redacts the
//          password when it logs hook errors.
//   * legacy:      authHTTPAddress = http://127.0.0.1:4000/internal/mediamtx/auth?secret=<secret>
//       -> works, but MediaMTX prints the whole URL (secret included) in its log when the hook times out.
//
// Usage:
//   node stub-auth-server.mjs [--port 4010] [--secret <shared>] [--control-user u --control-pass p] [--log <file.jsonl>]
//
// Lab control endpoints (loopback only, no auth - this is a test stub):
//   POST   /_lab/tokens            {"token":"...","path":"cam_...","ttlMs":300000}  -> register a stream token
//   DELETE /_lab/tokens/<token>    revoke a token
//   GET    /_lab/requests          every hook request received so far (secrets redacted)
//   DELETE /_lab/requests          clear the capture buffer
//   POST   /_lab/mode              {"mode":"normal"|"error500"|"slow","slowMs":15000,"sendExpireAt":true}
//   GET    /_lab/health

import http from "node:http";
import fs from "node:fs";
import crypto from "node:crypto";

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
};
const PORT = Number(arg("port", process.env.STUB_AUTH_PORT ?? "4010"));
const SECRET = arg("secret", process.env.MEDIAMTX_AUTH_HOOK_SECRET ?? "dev-hook-secret");
const CONTROL_USER = arg("control-user", process.env.MEDIAMTX_CONTROL_USER ?? "");
const CONTROL_PASS = arg("control-pass", process.env.MEDIAMTX_CONTROL_PASS ?? "");
const LOG_FILE = arg("log", "");

/** token -> { path, expiresAt } */
const tokens = new Map();
const captured = [];
let mode = "normal";
let slowMs = 15000;
// When true (default), an allowed READ is answered with {"expireAt": <token expiry>} so that MediaMTX
// itself closes the session at that instant (verified on v1.21.4; see docs/STREAMING.md).
let sendExpireAt = true;

// Redacted values keep their length and a short hash so two captures can be compared for equality
// (e.g. "is `token` the same value as `password`?") without the secret ever being written down.
const redact = (v) =>
  typeof v === "string" && v.length > 0
    ? `<redacted:${v.length} chars, sha256:${crypto.createHash("sha256").update(v).digest("hex").slice(0, 8)}>`
    : v;

const HOOK_USER = "mediamtx";
const safeEqual = (a, b) => {
  const x = crypto.createHash("sha256").update(String(a)).digest(), y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
function hookCallerOk(req, url) {
  const h = req.headers.authorization ?? "";
  if (h.startsWith("Basic ")) return safeEqual(Buffer.from(h.slice(6), "base64").toString("utf8"), `${HOOK_USER}:${SECRET}`);
  return safeEqual(url.searchParams.get("secret") ?? "", SECRET);
}

function decide(body, url, req) {
  if (!hookCallerOk(req, url)) return { allow: false, reason: "bad_hook_secret" };
  const { action, path, protocol, token, user, password, id, ip } = body;

  // Control API / metrics / pprof: only from the gateway's own host and only with the control
  // credentials (if configured) - never with a stream token.
  if (action === "api" || action === "metrics" || action === "pprof") {
    const local = ip === "127.0.0.1" || ip === "::1";
    if (local && CONTROL_USER && safeEqual(user, CONTROL_USER) && safeEqual(password, CONTROL_PASS)) return { allow: true, reason: "control_credentials" };
    return { allow: false, reason: "control_action_denied" };
  }
  if (action !== "read") return { allow: false, reason: `action_${action}_denied` };
  if (protocol !== "webrtc") return { allow: false, reason: `protocol_${protocol}_denied` };
  // id is null for "GET /<path>/" (MediaMTX's built-in player page); only real WHEP sessions carry an id.
  if (!id) return { allow: false, reason: "no_session_id" };
  if (!token) return { allow: false, reason: "missing_token" };
  const entry = tokens.get(token);
  if (!entry) return { allow: false, reason: "unknown_or_revoked_token" };
  if (Date.now() >= entry.expiresAt) return { allow: false, reason: "expired_token" };
  if (entry.path !== path) return { allow: false, reason: "token_path_mismatch" };
  return { allow: true, reason: "ok", expiresAt: entry.expiresAt };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 64 * 1024) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const json = (res, status, obj) => {
  const s = JSON.stringify(obj);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) });
  res.end(s);
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
  try {
    if (req.method === "POST" && url.pathname === "/internal/mediamtx/auth") {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); } catch { body = { _unparsed: raw }; }
      const decision = decide(body, url, req);
      const record = {
        receivedAt: new Date().toISOString(),
        method: req.method,
        urlPath: url.pathname,
        querySecretPresent: url.searchParams.has("secret"),
        headers: { "content-type": req.headers["content-type"], "user-agent": req.headers["user-agent"], authorization: redact(req.headers.authorization) },
        body: { ...body, token: redact(body.token), password: redact(body.password) },
        rawKeys: Object.keys(body),
        decision,
        mode,
      };
      captured.push(record);
      if (captured.length > 500) captured.shift();
      if (LOG_FILE) fs.appendFileSync(LOG_FILE, JSON.stringify(record) + "\n");
      if (mode === "error500") return json(res, 500, { error: "stub forced 500" });
      if (mode === "slow") await new Promise((r) => setTimeout(r, slowMs));
      // MediaMTX only looks at the status code: 2xx = allow, anything else = deny.
      if (!decision.allow) return json(res, 401, {});
      return json(res, 200, sendExpireAt && decision.expiresAt ? { expireAt: new Date(decision.expiresAt).toISOString() } : {});
    }
    if (url.pathname === "/_lab/health") return json(res, 200, { ok: true, tokens: tokens.size, captured: captured.length, mode });
    if (req.method === "POST" && url.pathname === "/_lab/tokens") {
      const b = JSON.parse(await readBody(req));
      if (!b.token || !b.path) return json(res, 400, { error: "token and path required" });
      const expiresAt = Date.now() + Number(b.ttlMs ?? 300000);
      tokens.set(b.token, { path: b.path, expiresAt });
      return json(res, 201, { path: b.path, expiresAt: new Date(expiresAt).toISOString() });
    }
    if (req.method === "DELETE" && url.pathname.startsWith("/_lab/tokens/")) {
      const t = decodeURIComponent(url.pathname.slice("/_lab/tokens/".length));
      return json(res, 200, { revoked: tokens.delete(t) });
    }
    if (req.method === "GET" && url.pathname === "/_lab/requests") return json(res, 200, captured);
    if (req.method === "DELETE" && url.pathname === "/_lab/requests") { captured.length = 0; return json(res, 200, { cleared: true }); }
    if (req.method === "POST" && url.pathname === "/_lab/mode") {
      const b = JSON.parse(await readBody(req));
      mode = b.mode ?? "normal";
      if (b.slowMs) slowMs = Number(b.slowMs);
      if (typeof b.sendExpireAt === "boolean") sendExpireAt = b.sendExpireAt;
      return json(res, 200, { mode, slowMs, sendExpireAt });
    }
    return json(res, 404, { error: "not found" });
  } catch (err) {
    return json(res, 500, { error: String(err?.message ?? err) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[stub-auth] listening on http://127.0.0.1:${PORT} (hook: POST /internal/mediamtx/auth?secret=...)`);
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
