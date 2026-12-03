/**
 * Embedded bootstrap for the Android app (nodejs-mobile, Node 18.20.4).
 *
 * Why this file exists instead of just running src/index.js:
 *   - src/index.js calls main() without exporting it and its main() ends in process.exit(),
 *     which is fatal here: nodejs-mobile CANNOT restart the Node runtime in-process.
 *   - So this bootstrap drives the exported startServer()/stopServer() directly, and keeps
 *     the runtime alive across stop/start cycles.
 *
 * Responsibilities:
 *   1. Inject DATA_DIR (os.homedir() is unreliable on Android) and the port env vars BEFORE
 *      importing src/ — src/config.js reads process.env at import time.
 *   2. Start the OpenAI-compatible server on loopback.
 *   3. Serve a loopback-only control API (/state, /start, /stop) that the foreground service,
 *      the bubble and the Activity use. This avoids needing any native->JS bridge.
 *   4. Record boot failures to <DATA_DIR>/opapi-boot.log so they are diagnosable on-device.
 *
 * This file is CommonJS (assets/nodejs-project/package.json has "type": "commonjs") so that
 * Node does not need an --input-type flag; src/ keeps its own package.json with "type": "module".
 */

"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const CONTROL_HOST = "127.0.0.1";
const CONTROL_PORT_ATTEMPTS = 10;

// ---------------------------------------------------------------------------
// Environment. Must happen before any src/ import.
// ---------------------------------------------------------------------------
// Android cannot set the process environment (System.getenv is read-only), so the Kotlin
// side passes configuration as argv flags: --DATA_DIR=... --PORT=... (allowlisted below).
const ALLOWED_ARG_KEYS = new Set([
  "DATA_DIR",
  "PORT",
  "HOST",
  "CONTROL_PORT",
  "CONTROL_TOKEN",
  "BOOT_LOG",
  "AUTOSTART",
  "LOCAL_API_KEY",
  "DEBUG",
  // The Android app renders a native dashboard, so it passes SERVE_WEB=0.
  "SERVE_WEB",
]);
for (const raw of process.argv.slice(2)) {
  const match = /^--([A-Z_]+)=(.*)$/.exec(raw);
  if (match && ALLOWED_ARG_KEYS.has(match[1])) process.env[match[1]] = match[2];
}

const dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
process.env.DATA_DIR = dataDir;
if (!process.env.PORT) process.env.PORT = "18080";
// "localhost" may resolve to ::1 only, which would make the server unreachable from any
// 127.0.0.1 client (bubble, Activity, other apps). Pin IPv4 loopback unless set explicitly.
if (!process.env.HOST || process.env.HOST === "localhost") process.env.HOST = "127.0.0.1";

const controlPortBase = Number(process.env.CONTROL_PORT || 18081);
const controlToken = process.env.CONTROL_TOKEN || "";
const bootLogPath = process.env.BOOT_LOG || path.join(dataDir, "opapi-boot.log");

fs.mkdirSync(dataDir, { recursive: true });

function logBoot(level, message, extra) {
  const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${message}${
    extra ? ` ${JSON.stringify(extra)}` : ""
  }`;
  // stdout/stderr are piped to logcat by node_jni.cpp.
  if (level === "error") console.error(line);
  else console.log(line);
  try {
    fs.appendFileSync(bootLogPath, `${line}\n`);
  } catch {
    /* logging must never take the runtime down */
  }
}

// ---------------------------------------------------------------------------
// Runtime state, mirrored to the UI through the control API.
// ---------------------------------------------------------------------------
const state = {
  running: false,
  starting: false,
  booted: false,
  apiPort: null,
  apiHost: null,
  startedAt: null,
  lastError: null,
  models: 0,
  catalogOrigin: null,
  // Injected into requests that don't specify their own reasoning effort.
  reasoningEffort: "",
};

/** @type {import("node:http").Server|null} */
let apiServer = null;
/** Modules are imported lazily so env vars above are already in place. */
let mods = null;

async function loadModules() {
  if (mods) return mods;
  const [server, discovery, localAuth] = await Promise.all([
    import("./src/server.js"),
    import("./src/catalog/discovery.js"),
    import("./src/auth/local-auth.js"),
  ]);
  mods = { server, discovery, localAuth };
  return mods;
}

/** Boot work that must run once: auth key + live catalog discovery. */
async function ensureBooted() {
  const { discovery, localAuth } = await loadModules();
  if (!state.booted) {
    localAuth.initLocalAuth();
    const models = await discovery.initCatalog();
    state.models = Array.isArray(models) ? models.length : 0;
    state.catalogOrigin = discovery.getCatalogOrigin();
    state.booted = true;
    logBoot("info", "catalog ready", { models: state.models, origin: state.catalogOrigin });
  }
  return mods;
}

async function startApi() {
  if (state.running) return state;
  state.starting = true;
  state.lastError = null;
  try {
    const { server } = await ensureBooted();
    // No argument on purpose: startServer() uses config.port (from env PORT) and
    // auto-increments if the port is taken, returning the port it actually bound.
    const started = await server.startServer();
    apiServer = started.server;
    state.apiPort = started.port;
    state.apiHost = started.host;
    state.running = true;
    state.startedAt = Date.now();
    logBoot("info", "api server listening", { port: state.apiPort, host: state.apiHost });
  } catch (err) {
    state.lastError = err && err.message ? err.message : String(err);
    logBoot("error", "api server failed to start", { error: state.lastError, stack: err?.stack });
  } finally {
    state.starting = false;
  }
  return state;
}

async function stopApi() {
  if (!state.running || !apiServer) {
    state.running = false;
    return state;
  }
  const { server } = await loadModules();
  const closing = apiServer;
  apiServer = null;
  state.running = false;
  await server.stopServer(closing);
  state.startedAt = null;
  logBoot("info", "api server stopped (node runtime kept alive)");
  return state;
}

/** Reads the bridge's own /health over loopback so the UI gets one stable shape. */
async function readHealth() {
  if (!state.running || !state.apiPort) return null;
  try {
    const res = await fetch(`http://${state.apiHost || CONTROL_HOST}:${state.apiPort}/health`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function snapshot() {
  const health = await readHealth();
  let apiKey = null;
  try {
    const { localAuth } = await loadModules();
    apiKey = localAuth.getLocalApiKey();
  } catch {
    /* key is optional for the UI */
  }
  return {
    running: state.running,
    starting: state.starting,
    apiPort: state.apiPort,
    apiHost: state.apiHost,
    startedAt: state.startedAt,
    uptimeMs: state.startedAt ? Date.now() - state.startedAt : 0,
    models: state.models,
    catalogOrigin: state.catalogOrigin,
    lastError: state.lastError,
    apiKey,
    bootLogPath,
    reasoningEffort: state.reasoningEffort,
    health,
  };
}

// ---------------------------------------------------------------------------
// Control API (loopback only). If CONTROL_TOKEN is set, callers must send it in
// the x-control-token header — any app on the device can reach 127.0.0.1.
// ---------------------------------------------------------------------------
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/** Reads a small JSON body (the control API only ever receives tiny payloads). */
function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("control body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("control body is not valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function isAuthorized(req) {
  if (!controlToken) return true;
  return req.headers["x-control-token"] === controlToken;
}

const controlServer = http.createServer(async (req, res) => {
  try {
    if (!isAuthorized(req)) return sendJson(res, 401, { error: "unauthorized" });
    const url = new URL(req.url, `http://${CONTROL_HOST}`);
    const route = `${req.method} ${url.pathname}`;

    if (route === "GET /ping") return sendJson(res, 200, { ok: true });
    if (route === "GET /state") return sendJson(res, 200, await snapshot());
    if (route === "POST /start") return sendJson(res, 200, await startApi());
    if (route === "POST /stop") return sendJson(res, 200, await stopApi());
    // Restart = stop then start. The Node runtime itself stays alive (it cannot restart
    // in-process), only the HTTP listener is rebuilt.
    if (route === "POST /restart") {
      await stopApi();
      return sendJson(res, 200, await startApi());
    }
    // Server-side default reasoning effort, driven by the Kotlin dashboard.
    // "" clears it so each client's own setting wins again.
    if (route === "POST /reasoning") {
      const payload = await readJsonBody(req);
      const raw = typeof payload.effort === "string" ? payload.effort.trim().toLowerCase() : "";
      const allowed = new Set(["", "low", "medium", "high"]);
      state.reasoningEffort = allowed.has(raw) ? raw : "";
      // Imported lazily like the other src/ modules so config is read once, after env setup.
      const { config } = await import("./src/config.js");
      config.defaultReasoningEffort = state.reasoningEffort;
      logBoot("info", "reasoning default updated", { effort: state.reasoningEffort || "(client decides)" });
      return sendJson(res, 200, await snapshot());
    }
    return sendJson(res, 404, { error: "not_found", route });
  } catch (err) {
    logBoot("error", "control api error", { error: err?.message });
    return sendJson(res, 500, { error: err?.message ?? "internal_error" });
  }
});

function listenOnFirstFreePort(port, attemptsLeft) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err.code === "EADDRINUSE" && attemptsLeft > 0) {
        controlServer.off("listening", onListening);
        resolve(listenOnFirstFreePort(port + 1, attemptsLeft - 1));
        return;
      }
      reject(err);
    };
    const onListening = () => {
      controlServer.off("error", onError);
      resolve(port);
    };
    controlServer.once("error", onError);
    controlServer.once("listening", onListening);
    controlServer.listen(port, CONTROL_HOST);
  });
}

async function main() {
  const port = await listenOnFirstFreePort(controlPortBase, CONTROL_PORT_ATTEMPTS);
  process.env.CONTROL_PORT = String(port);
  logBoot("info", "control api listening", { port });

  // The control port can be bumped if 18081 is taken, so publish the port that actually
  // bound (plus the token) for the Kotlin side to discover. Loopback traffic only.
  try {
    fs.writeFileSync(
      path.join(dataDir, "control.json"),
      JSON.stringify({ port, token: controlToken, pid: process.pid, writtenAt: Date.now() })
    );
  } catch (err) {
    logBoot("error", "could not write control.json", { error: err?.message });
  }

  const autoStart = process.env.AUTOSTART !== "0";
  if (autoStart) await startApi();
}

main().catch((err) => {
  state.lastError = err?.message ?? String(err);
  logBoot("error", "bootstrap failed", { error: state.lastError, stack: err?.stack });
  // Deliberately no process.exit(): the control API must stay up so the UI can show the
  // failure and let the user retry via POST /start.
});

// Only meaningful outside Android (Ctrl-C during local testing).
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    logBoot("info", `received ${signal}, shutting down`);
    stopApi()
      .catch(() => {})
      .finally(() => {
        controlServer.close(() => process.exit(0));
      });
  });
}
