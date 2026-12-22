#!/usr/bin/env node
// WHEP browser probe: opens a REAL browser (Playwright), plays one WHEP stream with a bearer
// token and reports what the browser observed (HTTP status of the WHEP POST, peer-connection
// states, decoded frames, codec, video size, and what happens while it keeps watching).
//
// This script has no dependency inside cctv-api. It needs `playwright-core` from one of:
//   * $PLAYWRIGHT_MODULE_DIR                                   (a directory that contains node_modules)
//   * %LOCALAPPDATA%\cctv-crm-dev\streaming-lab                (created by install-tools.ps1)
//   * the current working directory / this script's directory  (if the project has playwright)
//
// Usage:
//   node whep-probe.mjs --whep-url http://127.0.0.1:8889/cam_<32hex>/whep --token <stream token> [options]
//
// Options:
//   --browser msedge|chrome|chromium   default msedge (system Edge; has H.264). "chromium" = Playwright's bundled build.
//   --origin <origin>                  page origin used for the WHEP request (CORS). Default http://localhost:5173
//   --no-token                         send no Authorization header at all
//   --audio                            also offer a recvonly AUDIO transceiver (to test whether the gateway would forward audio)
//   --ice-servers <json>               RTCIceServer[] exactly as returned in StreamSession.iceServers
//   --live-timeout <s>                 how long to wait for the first decoded frame (default 20)
//   --hold-seconds <s>                 after going live, keep watching this long and record every state change (default 3)
//   --no-teardown                      do not DELETE the WHEP session at the end (leave it to the gateway)
//   --expect live|rejected|any         exit code 0 only if the outcome matches (default any)
//   --headed                           show the browser window
//   --out <file>                       also write the JSON result to a file
//   --quiet                            print only the JSON result
//
// Exit codes: 0 = outcome matched --expect, 1 = it did not, 2 = usage / environment error.
//
// The token is never printed. Result `outcome` is one of:
//   live | rejected (WHEP POST not 2xx) | no_media (answer accepted but nothing decoded) | error

import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

// `--browser chromium` uses Playwright's own Chromium; install-tools.ps1 -WithChromium puts it here.
if (!process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.LOCALAPPDATA) {
  const bundled = path.join(process.env.LOCALAPPDATA, "cctv-crm-dev", "tools", "ms-playwright");
  if (fs.existsSync(bundled)) process.env.PLAYWRIGHT_BROWSERS_PATH = bundled;
}

function loadPlaywright() {
  const dirs = [
    process.env.PLAYWRIGHT_MODULE_DIR,
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "cctv-crm-dev", "streaming-lab"),
    process.cwd(),
    scriptDir,
  ].filter(Boolean);
  for (const dir of dirs) {
    const req = createRequire(path.join(dir, "noop.js"));
    for (const name of ["playwright-core", "playwright"]) {
      try { return req(name); } catch { /* try next */ }
    }
  }
  throw new Error(`playwright-core not found. Run scripts/streaming/install-tools.ps1 (looked in: ${dirs.join("; ")})`);
}

// ---------------------------------------------------------------------------------------------
// Code that runs INSIDE the browser page. Kept deliberately close to the client in docs/STREAMING.md.
// ---------------------------------------------------------------------------------------------
function pageMain() {
  const t0 = performance.now();
  const state = {
    events: [],            // [{ t, type, value }]
    http: null,            // { status, statusText, location, contentType, bodySnippet, headers }
    error: null,
    firstFrameAtMs: null,
    stats: null,
    deleteStatus: null,
    offerCodecs: [],
    answerCodecs: [],
    answerMedia: [],
    answerCandidates: [],  // ICE candidates the gateway put in its answer: "typ/proto/address/port"
  };
  const log = (type, value) => state.events.push({ t: Math.round(performance.now() - t0), type, value });
  window.__probe = state;

  const sdpCodecs = (sdp) => [...sdp.matchAll(/^a=rtpmap:\d+ ([^/\r\n]+)/gm)].map((m) => m[1]).filter((c, i, a) => a.indexOf(c) === i);
  const sdpMedia = (sdp) => [...sdp.matchAll(/^m=(\w+) (\d+)[^\r\n]*(?:\r?\n(?!m=)[^\r\n]*)*/gm)].map((m) => {
    const dir = /^a=(sendrecv|sendonly|recvonly|inactive)/m.exec(m[0]);
    return { kind: m[1], port: Number(m[2]), direction: dir ? dir[1] : null };
  });

  async function collectStats(pc) {
    const out = { video: null, audio: null, candidatePair: null };
    const report = await pc.getStats();
    const byId = new Map();
    report.forEach((s) => byId.set(s.id, s));
    report.forEach((s) => {
      if (s.type === "inbound-rtp") {
        const codec = s.codecId ? byId.get(s.codecId) : null;
        out[s.kind] = {
          framesDecoded: s.framesDecoded ?? null, framesReceived: s.framesReceived ?? null, keyFramesDecoded: s.keyFramesDecoded ?? null,
          frameWidth: s.frameWidth ?? null, frameHeight: s.frameHeight ?? null, bytesReceived: s.bytesReceived ?? null,
          packetsReceived: s.packetsReceived ?? null, decoderImplementation: s.decoderImplementation ?? null,
          codec: codec ? codec.mimeType : null, sdpFmtpLine: codec ? codec.sdpFmtpLine ?? null : null,
        };
      }
      if (s.type === "transport" && s.selectedCandidatePairId) {
        const pair = byId.get(s.selectedCandidatePairId);
        if (pair) {
          const l = byId.get(pair.localCandidateId), r = byId.get(pair.remoteCandidateId);
          out.candidatePair = {
            state: pair.state,
            local: l ? { type: l.candidateType, protocol: l.protocol } : null,
            remote: r ? { type: r.candidateType, protocol: r.protocol, port: r.port } : null,
          };
        }
      }
    });
    return out;
  }

  window.__start = async ({ whepUrl, token, withAudio, iceServers }) => {
    const video = document.querySelector("video");
    for (const ev of ["loadedmetadata", "playing", "waiting", "stalled", "ended", "error", "emptied"]) {
      video.addEventListener(ev, () => log("video", ev));
    }
    const pc = new RTCPeerConnection({ iceServers: iceServers ?? [] });
    window.__pc = pc;
    pc.addEventListener("connectionstatechange", () => log("connectionState", pc.connectionState));
    pc.addEventListener("iceconnectionstatechange", () => log("iceConnectionState", pc.iceConnectionState));
    pc.addEventListener("signalingstatechange", () => log("signalingState", pc.signalingState));
    pc.addEventListener("track", (e) => {
      log("track", e.track.kind);
      e.track.addEventListener("mute", () => log("trackMute", e.track.kind));
      e.track.addEventListener("unmute", () => log("trackUnmute", e.track.kind));
      e.track.addEventListener("ended", () => log("trackEnded", e.track.kind));
      if (!video.srcObject) video.srcObject = new MediaStream();
      video.srcObject.addTrack(e.track);
    });
    if ("requestVideoFrameCallback" in video) {
      video.requestVideoFrameCallback(() => { state.firstFrameAtMs = Math.round(performance.now() - t0); log("video", "firstFramePresented"); });
    }

    pc.addTransceiver("video", { direction: "recvonly" });
    if (withAudio) pc.addTransceiver("audio", { direction: "recvonly" });
    await pc.setLocalDescription(await pc.createOffer());
    // Non-trickle: wait (max 1.5 s) for ICE gathering so the offer carries our candidates.
    await new Promise((resolve) => {
      if (pc.iceGatheringState === "complete") return resolve();
      const timer = setTimeout(resolve, 1500);
      pc.addEventListener("icegatheringstatechange", () => {
        if (pc.iceGatheringState === "complete") { clearTimeout(timer); resolve(); }
      });
    });
    state.offerCodecs = sdpCodecs(pc.localDescription.sdp);

    const headers = { "Content-Type": "application/sdp" };
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetch(whepUrl, { method: "POST", headers, body: pc.localDescription.sdp });
    } catch (err) {
      state.error = `fetch failed: ${err && err.message}`; // network error OR blocked by CORS
      log("error", state.error);
      return;
    }
    const body = await res.text();
    const hdrs = {};
    res.headers.forEach((v, k) => { hdrs[k] = v; });
    state.http = {
      status: res.status, statusText: res.statusText, location: res.headers.get("Location"),
      contentType: res.headers.get("Content-Type"), headers: hdrs,
      bodySnippet: res.ok ? `(sdp answer, ${body.length} chars)` : body.slice(0, 500),
    };
    log("whepPost", res.status);
    if (!res.ok) return;
    state.answerCodecs = sdpCodecs(body);
    state.answerMedia = sdpMedia(body);
    state.answerSdp = body;
    state.answerCandidates = [...body.matchAll(/^a=candidate:\S+ \d+ (\S+) \d+ (\S+) (\d+) typ (\S+)/gm)]
      .map((m) => `${m[4]}/${m[1].toLowerCase()}/${m[2]}/${m[3]}`).filter((c, i, a) => a.indexOf(c) === i);
    window.__sessionUrl = res.headers.get("Location") ? new URL(res.headers.get("Location"), whepUrl).toString() : null;
    try {
      await pc.setRemoteDescription({ type: "answer", sdp: body });
    } catch (err) {
      state.error = `setRemoteDescription failed: ${err && err.message}`;
      log("error", state.error);
    }
  };

  window.__snapshot = async () => {
    const video = document.querySelector("video");
    const pc = window.__pc;
    if (pc) state.stats = await collectStats(pc);
    return {
      ...state,
      connectionState: pc ? pc.connectionState : null,
      iceConnectionState: pc ? pc.iceConnectionState : null,
      videoWidth: video.videoWidth, videoHeight: video.videoHeight, readyState: video.readyState,
      paused: video.paused, currentTime: video.currentTime,
      audioTracks: video.srcObject ? video.srcObject.getAudioTracks().length : 0,
      videoTracks: video.srcObject ? video.srcObject.getVideoTracks().length : 0,
      sessionUrl: window.__sessionUrl ?? null,
    };
  };

  window.__teardown = async (token) => {
    const pc = window.__pc;
    if (window.__sessionUrl) {
      try {
        const headers = token !== null ? { Authorization: `Bearer ${token}` } : {};
        const r = await fetch(window.__sessionUrl, { method: "DELETE", headers });
        state.deleteStatus = r.status;
      } catch (err) { state.deleteStatus = `failed: ${err && err.message}`; }
    }
    if (pc) pc.close();
    return state.deleteStatus;
  };
}

const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>whep-probe</title></head>
<body style="margin:0;background:#111"><video autoplay muted playsinline style="width:640px;height:360px"></video>
<script>(${pageMain.toString()})();</script></body></html>`;

/**
 * Runs one probe. `hooks.onLive(ctx)` (optional) is called once the stream is live; it may kick the
 * session, delete the path, stop the camera... and the probe keeps recording what the browser sees.
 */
export async function runProbe(opts, hooks = {}) {
  const {
    whepUrl, token = null, browser = "msedge", origin = "http://localhost:5173", withAudio = false, iceServers = [],
    liveTimeoutMs = 20000, holdMs = 3000, teardown = true, headed = false,
  } = opts;
  const { chromium } = loadPlaywright();
  const launch = {
    headless: !headed,
    args: ["--autoplay-policy=no-user-gesture-required"],
  };
  if (browser === "msedge" || browser === "chrome") launch.channel = browser;
  else if (browser !== "chromium") throw new Error(`unknown browser: ${browser}`);

  const result = { whepUrl, browser, browserVersion: null, origin, outcome: "error", tokenSent: token !== null, withAudio };
  const b = await chromium.launch(launch);
  try {
    result.browserVersion = b.version();
    const context = await b.newContext();
    // The probe page is fulfilled by Playwright (no real server), so Chromium cannot tell it came from
    // loopback and its Local Network Access check would block the request to a loopback/private gateway
    // ("Permission was denied ... to access the `loopback` address space"). A real page served from
    // localhost is same-address-space and is not affected; a PUBLIC page talking to a PRIVATE-IP gateway
    // is - see docs/STREAMING.md, "Production network notes".
    try {
      await context.grantPermissions(["local-network-access"], { origin });
      result.localNetworkAccessGranted = true;
    } catch (err) {
      result.localNetworkAccessGranted = `not granted: ${String(err && err.message).split("\n")[0]}`;
    }
    const page = await context.newPage();
    const consoleErrors = [];
    page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300)); });
    // Serve the probe page from the requested origin WITHOUT a web server, so the WHEP request is a
    // genuine cross-origin request (preflight + CORS) exactly as it will be from the admin panel.
    const pageUrl = `${origin.replace(/\/$/, "")}/__whep_probe__`;
    await page.route(pageUrl, (route) => route.fulfill({ status: 200, contentType: "text/html", body: PAGE_HTML }));
    await page.goto(pageUrl);
    await page.evaluate((a) => window.__start(a), { whepUrl, token, withAudio, iceServers });

    const snap = () => page.evaluate(() => window.__snapshot());
    let s = await snap();
    if (s.http && s.http.status >= 200 && s.http.status < 300 && !s.error) {
      const deadline = Date.now() + liveTimeoutMs;
      while (Date.now() < deadline) {
        s = await snap();
        const v = s.stats && s.stats.video;
        if (s.connectionState === "connected" && v && v.framesDecoded > 0 && s.videoWidth > 0) break;
        if (s.connectionState === "failed" || s.connectionState === "closed") break;
        await new Promise((r) => setTimeout(r, 250));
      }
      const v = s.stats && s.stats.video;
      const live = s.connectionState === "connected" && !!v && v.framesDecoded > 0 && s.videoWidth > 0;
      result.outcome = live ? "live" : "no_media";
      result.atLive = { connectionState: s.connectionState, iceConnectionState: s.iceConnectionState, videoWidth: s.videoWidth,
        videoHeight: s.videoHeight, stats: s.stats, firstFrameAtMs: s.firstFrameAtMs, audioTracks: s.audioTracks };
      if (live) {
        if (hooks.onLive) result.onLive = await hooks.onLive({ snapshot: s, page, snap });
        // Keep watching: sample once a second so stalls (framesDecoded not advancing) are visible.
        const samples = [];
        const holdUntil = Date.now() + holdMs;
        while (Date.now() < holdUntil) {
          await new Promise((r) => setTimeout(r, 1000));
          const h = await snap();
          samples.push({ at: Date.now(), t: h.events.length ? Math.round(h.currentTime * 1000) : 0, connectionState: h.connectionState,
            iceConnectionState: h.iceConnectionState, framesDecoded: h.stats && h.stats.video ? h.stats.video.framesDecoded : null,
            bytesReceived: h.stats && h.stats.video ? h.stats.video.bytesReceived : null });
        }
        result.holdSamples = samples;
      }
    } else if (s.http) {
      result.outcome = "rejected";
    }
    if (teardown) await page.evaluate((t) => window.__teardown(t), token);
    s = await snap();
    result.http = s.http;
    result.error = s.error;
    result.offerCodecs = s.offerCodecs;
    result.answerCodecs = s.answerCodecs;
    result.answerMedia = s.answerMedia;
    result.answerCandidates = s.answerCandidates;
    if (opts.includeAnswerSdp) result.answerSdp = s.answerSdp ?? null; // lab use only (leak scans); not printed by the CLI
    result.final = { connectionState: s.connectionState, iceConnectionState: s.iceConnectionState, videoWidth: s.videoWidth,
      videoHeight: s.videoHeight, stats: s.stats, deleteStatus: s.deleteStatus, audioTracks: s.audioTracks, videoTracks: s.videoTracks };
    result.events = s.events;
    result.sessionUrl = s.sessionUrl;
    result.consoleErrors = consoleErrors;
  } finally {
    await b.close();
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { o._.push(a); continue; }
    const key = a.slice(2);
    const flag = ["no-token", "audio", "no-teardown", "headed", "quiet", "help"].includes(key);
    o[key] = flag ? true : argv[++i];
  }
  return o;
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  const whepUrl = a["whep-url"] ?? a._[0];
  const token = a["no-token"] ? null : a.token ?? a._[1] ?? process.env.WHEP_TOKEN ?? null;
  if (a.help || !whepUrl) {
    console.error("usage: node whep-probe.mjs --whep-url <url> --token <token> [--browser msedge|chrome|chromium] [--expect live|rejected|any] [--hold-seconds n] [--audio] [--no-token] [--out file]");
    process.exit(2);
  }
  const expect = a.expect ?? "any";
  let result;
  try {
    result = await runProbe({
      whepUrl, token, browser: a.browser ?? "msedge", origin: a.origin ?? "http://localhost:5173", withAudio: !!a.audio,
      iceServers: a["ice-servers"] ? JSON.parse(a["ice-servers"]) : [],
      liveTimeoutMs: Number(a["live-timeout"] ?? 20) * 1000, holdMs: Number(a["hold-seconds"] ?? 3) * 1000,
      teardown: !a["no-teardown"], headed: !!a.headed,
    });
  } catch (err) {
    console.error(`[whep-probe] ${err && err.message}`);
    process.exit(2);
  }
  const text = JSON.stringify(result, null, 2);
  if (a.out) fs.writeFileSync(a.out, text);
  console.log(text);
  if (!a.quiet) {
    const v = result.atLive && result.atLive.stats && result.atLive.stats.video;
    console.error(`[whep-probe] outcome=${result.outcome} http=${result.http ? result.http.status : "-"} ` +
      `codec=${v ? v.codec : "-"} framesDecoded=${v ? v.framesDecoded : "-"} size=${result.atLive ? `${result.atLive.videoWidth}x${result.atLive.videoHeight}` : "-"}`);
  }
  process.exit(expect === "any" || expect === result.outcome ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
