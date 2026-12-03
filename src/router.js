import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { log } from "./utils/logger.js";
import { sendJsonError } from "./utils/errors.js";
import { validateLocalAuth, getLocalApiKey } from "./auth/local-auth.js";
import { getAliveCatalog, findModel, getProviderFor } from "./catalog/discovery.js";
import { effectiveMaxTokens } from "./catalog/token-budget.js";
import { transformOpencodeBody, opencodeHeaders, restoreToolAliases, burnSessionId } from "./adapters/opencode-zen.js";
import { kiloHeaders } from "./adapters/kilo.js";
import { checkRateLimit } from "./proxy/rate-limit.js";
import { planModelAttempts, shouldFailover, soonestQuotaRetrySeconds } from "./proxy/model-failover.js";
import {
  upstreamHealth,
  recordUpstreamFailure,
  describeCooldown,
} from "./proxy/upstream-health.js";
import {
  relayFetch,
  responseVia,
  getRelayStats,
  getRelayDetails,
  addRelay,
  removeRelay,
  setActiveRelay,
  setRelayEnabled,
} from "./proxy/relay.js";
import { getProxyDetails, setProxyConfig } from "./proxy/forward-proxy.js";
import { deployVercelRelay, deployCloudflareRelay } from "./proxy/relay-deploy.js";
import { pipeUpstreamStream, aggregateStreamToResponse } from "./proxy/stream.js";

const ALLOWED_METHODS = new Set(["GET", "POST", "OPTIONS", "HEAD"]);
const PATH_TRAVERSAL_PATTERN = /\.\./;

/**
 * Thrown inside the forwarding block when the upstream refuses the MODEL we used.
 *
 * The free budget is metered per model, so this is not a failure of the request — the outer
 * attempt loop catches it and replays the same payload on the next model. Anything that is
 * not worth retrying (IP flags, deterministic 4xx) is turned straight into a response.
 */
class UpstreamFailover {
  constructor({ status, scope, errText, triage }) {
    this.status = status;
    this.scope = scope;
    this.errText = errText;
    this.triage = triage;
  }
}

let cachedHtml = null;
let cachedHtmlPath = null;

function getWebHtml() {
  if (cachedHtml && !config.debug) return cachedHtml;
  if (!cachedHtmlPath) {
    cachedHtmlPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "web", "index.html");
  }
  cachedHtml = fs.readFileSync(cachedHtmlPath, "utf8");
  return cachedHtml;
}

function getClientIP(req) {
  const addr = req.socket?.remoteAddress;
  if (!addr) return "127.0.0.1";
  return addr.startsWith("::ffff:") ? addr.slice(7) : addr;
}

/**
 * Stable per-caller identity for rate limiting.
 *
 * The socket address is the WRONG key behind a reverse proxy: on Vercel, nginx or Cloudflare
 * every request arrives from the same hop, so keying on it gave all callers one shared
 * budget and the 201st request of ANY caller answered 429 to everybody. The edge headers
 * carry the real client, so prefer them and fall back to the socket.
 *
 * A caller can spoof these headers, but that only earns them their own separate bucket —
 * they cannot consume anyone else's.
 */
export function clientIdentity(req) {
  const header = (name) => {
    const raw = req.headers?.[name];
    if (Array.isArray(raw)) return raw[0]?.trim() ?? "";
    return typeof raw === "string" ? raw.trim() : "";
  };

  const forwarded = header("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const edge = header("x-real-ip") || header("cf-connecting-ip") || header("x-vercel-forwarded-for");
  if (edge) return edge;

  return getClientIP(req);
}

async function readBody(req, maxBytes = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export async function handleRequest(req, res) {
  const method = req.method ?? "GET";
  if (!ALLOWED_METHODS.has(method)) {
    return sendJsonError(res, 405, "Method not allowed", "invalid_request_error");
  }

  // CORS Preflight
  if (method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS, HEAD",
      "access-control-allow-headers": "Content-Type, Authorization, x-api-key",
      "access-control-max-age": "86400",
    });
    return res.end();
  }

  const rawUrl = req.url || "/";
  if (PATH_TRAVERSAL_PATTERN.test(rawUrl)) {
    return sendJsonError(res, 403, "Forbidden path", "invalid_request_error");
  }

  const parsedUrl = new URL(rawUrl, `http://127.0.0.1:${config.port}`);
  const pathname = parsedUrl.pathname.replace(/\/+$/, "") || "/";

  // Public Health Checks
  if (pathname === "/health" || pathname === "/v1/health") {
    const alive = getAliveCatalog();
    const stats = getRelayStats();
    const proxy = getProxyDetails();
    const body = JSON.stringify({
      status: "ok",
      version: config.version || "1.6.0",
      runtime: `node/${process.version}`,
      uptime: process.uptime(),
      models: alive.length,
      modelsCount: alive.length,
      relay: {
        enabled: stats.enabled,
        active: stats.url || "direct",
        hits: stats.hits,
      },
      proxy,
      cooldowns: upstreamHealth.snapshot(),
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "content-length": Buffer.byteLength(body),
    });
    return res.end(body);
  }

  // Web GUI HTML Page (disabled on Android via SERVE_WEB=0: the app has a native dashboard)
  if (method === "GET" && (pathname === "/" || pathname === "/gui")) {
    if (!config.serveWeb) {
      return sendJsonError(res, 404, "Web GUI disabled (native dashboard)", "not_found");
    }
    try {
      const html = getWebHtml();
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-length": Buffer.byteLength(html),
      });
      return res.end(html);
    } catch (err) {
      return sendJsonError(res, 500, "Web GUI HTML file missing", "api_error");
    }
  }

  // PWA Manifest
  if (method === "GET" && pathname === "/manifest.json") {
    if (!config.serveWeb) {
      return sendJsonError(res, 404, "Web GUI disabled (native dashboard)", "not_found");
    }
    try {
      const manifest = fs.readFileSync(path.join(config.webDir || __dirname, "../web/manifest.json"), "utf8");
      res.writeHead(200, {
        "content-type": "application/manifest+json",
        "content-length": Buffer.byteLength(manifest),
        "cache-control": "public, max-age=86400",
      });
      return res.end(manifest);
    } catch {
      return sendJsonError(res, 404, "Manifest not found", "not_found");
    }
  }

  // Service Worker
  if (method === "GET" && pathname === "/sw.js") {
    if (!config.serveWeb) {
      return sendJsonError(res, 404, "Web GUI disabled (native dashboard)", "not_found");
    }
    try {
      const sw = fs.readFileSync(path.join(config.webDir || __dirname, "../web/sw.js"), "utf8");
      res.writeHead(200, {
        "content-type": "application/javascript",
        "content-length": Buffer.byteLength(sw),
        "cache-control": "public, max-age=0, must-revalidate",
        "service-worker-allowed": "/",
      });
      return res.end(sw);
    } catch {
      return sendJsonError(res, 404, "Service worker not found", "not_found");
    }
  }

  // GET /api/info
  if (method === "GET" && pathname === "/api/info") {
    const alive = getAliveCatalog();
    const stats = getRelayStats();
    const body = JSON.stringify({
      status: "ok",
      uptime: process.uptime(),
      apiKey: getLocalApiKey(),
      modelsCount: alive.length,
      relay: stats,
      cooldowns: upstreamHealth.snapshot(),
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "content-length": Buffer.byteLength(body),
    });
    return res.end(body);
  }

  // GET /api/relay
  if (method === "GET" && pathname === "/api/relay") {
    const details = getRelayDetails();
    const body = JSON.stringify(details);
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "content-length": Buffer.byteLength(body),
    });
    return res.end(body);
  }

  // POST /api/relay
  if (method === "POST" && pathname === "/api/relay") {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      return sendJsonError(res, 413, err.message, "invalid_request_error");
    }
    let body;
    try {
      body = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return sendJsonError(res, 400, "Malformed JSON", "invalid_request_error");
    }

    try {
      let result;
      switch (body.action) {
        case "toggle":
          result = setRelayEnabled(body.enabled);
          break;
        case "add":
          result = addRelay(body.url, body.label, body.auth);
          break;
        case "deploy-vercel": {
          if (!body.token || typeof body.token !== "string") {
            return sendJsonError(res, 400, "Missing required 'token' parameter for Vercel deploy", "invalid_request_error");
          }
          const name = body.name || "opencode-relay";
          const deployedUrl = await deployVercelRelay(body.token.trim(), name);
          result = addRelay(deployedUrl, `Vercel: ${name}`);
          setRelayEnabled(true);
          break;
        }
        case "deploy-cloudflare": {
          if (!body.token || typeof body.token !== "string") {
            return sendJsonError(res, 400, "Missing required 'token' parameter for Cloudflare deploy", "invalid_request_error");
          }
          const name = body.name || "opencode-relay";
          const deployed = await deployCloudflareRelay(body.token.trim(), name);
          result = addRelay(deployed.url, `Cloudflare: ${name}`, deployed.auth);
          setRelayEnabled(true);
          break;
        }
        case "use":
          result = setActiveRelay(body.url);
          break;
        case "remove":
          result = removeRelay(body.url);
          break;
        default:
          return sendJsonError(res, 400, "Unknown relay action. Allowed: toggle, add, use, remove, deploy-vercel, deploy-cloudflare", "invalid_request_error");
      }
      const resJson = JSON.stringify(result);
      res.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "content-length": Buffer.byteLength(resJson),
      });
      return res.end(resJson);
    } catch (err) {
      return sendJsonError(res, 400, err.message, "invalid_request_error");
    }
  }

  // GET /api/proxy
  if (method === "GET" && pathname === "/api/proxy") {
    const details = getProxyDetails();
    const resJson = JSON.stringify(details);
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "content-length": Buffer.byteLength(resJson),
    });
    return res.end(resJson);
  }

  // POST /api/proxy
  if (method === "POST" && pathname === "/api/proxy") {
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      const result = setProxyConfig(body);
      const resJson = JSON.stringify(result);
      res.writeHead(200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "content-length": Buffer.byteLength(resJson),
      });
      return res.end(resJson);
    } catch (err) {
      return sendJsonError(res, 400, err.message, "invalid_request_error");
    }
  }

  // Authentication check for /v1/* endpoints
  if (pathname.startsWith("/v1")) {
    const authResult = validateLocalAuth(req);
    if (!authResult.valid) {
      return sendJsonError(res, 401, authResult.message, "authentication_error", "invalid_api_key");
    }
  }

  // GET /v1/status
  if (method === "GET" && pathname === "/v1/status") {
    const alive = getAliveCatalog();
    const stats = getRelayStats();
    const proxy = getProxyDetails();
    const body = JSON.stringify({
      status: "active",
      models: alive.map((m) => ({ id: m.id, name: m.name, source: m.source })),
      relay: stats,
      proxy,
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "content-length": Buffer.byteLength(body),
    });
    return res.end(body);
  }

  // GET /v1/models
  if (method === "GET" && pathname === "/v1/models") {
    const alive = getAliveCatalog();
    const body = JSON.stringify({
      object: "list",
      data: alive.map((m) => ({
        id: m.id,
        object: "model",
        created: 1700000000,
        owned_by: m.source === "kilo" ? "kilocode" : "opencode",
        permission: [],
        context_window: m.contextWindow,
        max_tokens: m.maxTokens,
        reasoning: m.reasoning,
      })),
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "content-length": Buffer.byteLength(body),
    });
    return res.end(body);
  }

  // GET /v1/models/:model
  if (method === "GET" && pathname.startsWith("/v1/models/")) {
    const modelId = decodeURIComponent(pathname.slice("/v1/models/".length));
    const model = findModel(modelId);
    if (!model) {
      return sendJsonError(res, 404, `Model '${modelId}' not found`, "invalid_request_error", "model_not_found");
    }
    const body = JSON.stringify({
      id: model.id,
      object: "model",
      created: 1700000000,
      owned_by: model.source === "kilo" ? "kilocode" : "opencode",
      context_window: model.contextWindow,
      max_tokens: model.maxTokens,
      reasoning: model.reasoning,
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "content-length": Buffer.byteLength(body),
    });
    return res.end(body);
  }

  // POST /v1/chat/completions or POST /v1/responses
  if (method === "POST" && (pathname === "/v1/chat/completions" || pathname === "/v1/responses")) {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      return sendJsonError(res, 413, err.message, "invalid_request_error");
    }

    let parsedBody;
    try {
      parsedBody = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return sendJsonError(res, 400, "Malformed JSON request body", "invalid_request_error");
    }

    const requestedModel = parsedBody?.model;
    if (!requestedModel || typeof requestedModel !== "string") {
      return sendJsonError(res, 400, "Missing required 'model' parameter", "invalid_request_error");
    }

    // Server-side default reasoning (set from the Android dashboard via POST /reasoning).
    // It only fills in when the client said nothing, so per-request control always wins.
    if (config.defaultReasoningEffort) {
      const clientChoseReasoning =
        parsedBody.reasoning_effort !== undefined ||
        parsedBody.reasoning !== undefined ||
        parsedBody.thinking !== undefined;
      if (!clientChoseReasoning) {
        parsedBody.reasoning_effort = config.defaultReasoningEffort;
      }
    }

    const callerId = clientIdentity(req);
    const isKilo = getProviderFor(requestedModel) === "kilo";
    const upstream = isKilo ? "kilo" : "opencode";

    // Rate Limit Check (per caller, NOT per socket: see clientIdentity).
    const rateCheck = checkRateLimit(callerId, upstream);
    if (!rateCheck.allowed) {
      log("warn", "Rate limit exceeded", { caller: callerId, upstream });
      const resetSec = Math.max(1, Math.ceil((rateCheck.resetAt - Date.now()) / 1000));
      res.setHeader("Retry-After", String(resetSec));
      return sendJsonError(res, 429, `${upstream} rate limit exceeded. Try again in ${resetSec}s`, "rate_limit_error", "rate_limit_exceeded");
    }

    // Reactive upstream cooldown gate (v0.7.1 triage). Fail fast locally
    // instead of replaying a refusal the upstream already told us about.
    upstreamHealth.prune();
    const activeCooldown = upstreamHealth.cooldown(upstream, requestedModel);
    // A per-model quota cooldown is no longer fatal: planModelAttempts() skips that model and
    // the loop below tries the next one. Only an egress-wide IP flag — which every model on
    // this connection shares — is worth failing fast on.
    if (activeCooldown && activeCooldown.kind === "ip-flagged") {
      const retrySec = Math.max(1, Math.ceil((activeCooldown.until - Date.now()) / 1000));
      const reason = describeCooldown(activeCooldown);
      log("warn", "Upstream cooldown active, failing fast", {
        upstream,
        model: requestedModel,
        kind: activeCooldown.kind,
        retrySec,
      });
      res.setHeader("Retry-After", String(retrySec));
      return sendJsonError(
        res,
        activeCooldown.kind === "ip-flagged" ? 503 : 429,
        reason,
        "rate_limit_error",
        activeCooldown.kind === "ip-flagged" ? "egress_ip_flagged" : "quota_exhausted",
      );
    }

    const clientWantsStream = parsedBody.stream === true;

    // ---------------------------------------------------------------------------------
    // Model quota failover. The upstream meters its free budget PER MODEL, so a burned model
    // must not fail the request: walk the plan and replay on answers another model could fix.
    // `parsedBody` is re-cloned per attempt because transformOpencodeBody mutates it (session
    // ids, tool aliases, responses routing) and that state must not leak across models.
    // ---------------------------------------------------------------------------------
    const initialBody = structuredClone(parsedBody);
    const attempts = planModelAttempts({
      requestedModel,
      upstream,
      max: config.failoverAttempts,
    });

    for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex++) {
      const attemptModel = attempts[attemptIndex];
      const isLastAttempt = attemptIndex === attempts.length - 1;

      parsedBody = structuredClone(initialBody);
      parsedBody.model = attemptModel;

      try {
        if (isKilo) {
        // KiloCode Gateway
        const targetUrl = config.kiloChatUrl;
        const upstreamResponse = await relayFetch(targetUrl, {
          method: "POST",
          headers: kiloHeaders(),
          body: JSON.stringify(parsedBody),
          signal: AbortSignal.timeout(config.timeoutMs),
        });

        if (!upstreamResponse.ok) {
          const errText = await upstreamResponse.text().catch(() => "Unknown upstream error");
          const via = responseVia.get(upstreamResponse) ?? "direct";
          const triage = recordUpstreamFailure({
            upstream,
            model: attemptModel,
            status: upstreamResponse.status,
            body: errText,
            retryAfter: upstreamResponse.headers.get("retry-after"),
            relayActive: via !== "direct",
          });
          if (triage.cooldownMs > 0) {
            log("warn", "Upstream triaged, cooling down", {
              upstream,
              model: requestedModel,
              kind: triage.kind,
              cooldownMs: triage.cooldownMs,
            });
            res.setHeader("Retry-After", String(Math.ceil(triage.cooldownMs / 1000)));
          }
          throw new UpstreamFailover({
            status: upstreamResponse.status,
            scope: "Kilo upstream error",
            errText,
            triage,
          });
        }

        upstreamHealth.recordSuccess(upstream, attemptModel);

        if (clientWantsStream && upstreamResponse.body) {
          return pipeUpstreamStream(upstreamResponse.body, res, req, upstreamResponse.status);
        }

        // Non-streaming response handling
        const contentType = upstreamResponse.headers.get("content-type") || "";
        if (contentType.includes("text/event-stream") && upstreamResponse.body) {
          const aggregated = await aggregateStreamToResponse(upstreamResponse.body, attemptModel);
          const bodyJson = JSON.stringify(aggregated);
          res.writeHead(200, {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(bodyJson),
            "access-control-allow-origin": "*",
          });
          return res.end(bodyJson);
        }

        const data = await upstreamResponse.text();
        res.writeHead(upstreamResponse.status, {
          "content-type": contentType || "application/json",
          "access-control-allow-origin": "*",
        });
        return res.end(data);
      } else {
        // OpenCode Zen (v2 gate: /inference/v1)
        const modelDef = findModel(requestedModel);
        if (parsedBody.max_tokens !== undefined || parsedBody.max_completion_tokens !== undefined || parsedBody.max_output_tokens !== undefined) {
          const reqTok = parsedBody.max_tokens ?? parsedBody.max_completion_tokens ?? parsedBody.max_output_tokens;
          const effTok = effectiveMaxTokens(reqTok, modelDef, parsedBody);
          if (parsedBody.max_output_tokens !== undefined) {
            parsedBody.max_output_tokens = effTok;
          } else if (parsedBody.max_completion_tokens !== undefined) {
            parsedBody.max_completion_tokens = effTok;
          } else {
            parsedBody.max_tokens = effTok;
          }
        }

        const { responsesPath } = transformOpencodeBody(parsedBody);
        const aliases = parsedBody.__bansosToolAliases;
        delete parsedBody.__bansosToolAliases;

        const relayStats = getRelayStats();
        if (relayStats.enabled && relayStats.url) {
          const maxTok = parsedBody.max_tokens ?? parsedBody.max_output_tokens ?? parsedBody.max_completion_tokens;
          if (typeof maxTok === "number" && maxTok > config.relayMaxTokens) {
            if ("max_output_tokens" in parsedBody) {
              parsedBody.max_output_tokens = config.relayMaxTokens;
            } else if ("max_completion_tokens" in parsedBody) {
              parsedBody.max_completion_tokens = config.relayMaxTokens;
            } else {
              parsedBody.max_tokens = config.relayMaxTokens;
            }
          }
        }

        const isResponsesEndpoint = pathname === "/v1/responses" || responsesPath || (parsedBody.input && !parsedBody.messages);
        const targetPath = isResponsesEndpoint ? "/responses" : "/chat/completions";
        const baseInference = (config.upstreamOpenCodeInference || "https://opencode.ai/inference/v1").replace(/\/+$/, "");
        const fullUrl = `${baseInference}${targetPath}`;

        const headers = opencodeHeaders(false);
        headers["content-type"] = "application/json";

        const upstreamResponse = await relayFetch(fullUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(parsedBody),
          signal: AbortSignal.timeout(config.timeoutMs),
        });

        if (!upstreamResponse.ok) {
          const errText = await upstreamResponse.text().catch(() => "Unknown upstream error");
          const via = responseVia.get(upstreamResponse) ?? "direct";
          const triage = recordUpstreamFailure({
            upstream,
            model: attemptModel,
            status: upstreamResponse.status,
            body: errText,
            retryAfter: upstreamResponse.headers.get("retry-after"),
            relayActive: via !== "direct",
          });
          if (triage.kind === "quota") {
            burnSessionId();
          }
          if (triage.cooldownMs > 0) {
            log("warn", "Upstream triaged, cooling down", {
              upstream,
              model: requestedModel,
              kind: triage.kind,
              cooldownMs: triage.cooldownMs,
            });
            res.setHeader("Retry-After", String(Math.ceil(triage.cooldownMs / 1000)));
          }
          throw new UpstreamFailover({
            status: upstreamResponse.status,
            scope: "OpenCode upstream error",
            errText,
            triage,
          });
        }

        upstreamHealth.recordSuccess(upstream, attemptModel);

        if (clientWantsStream && upstreamResponse.body) {
          return pipeUpstreamStream(upstreamResponse.body, res, req, upstreamResponse.status, aliases);
        }

        // Upstream OpenCode always streams; aggregate to standard JSON if client asked for non-stream
        if (upstreamResponse.body) {
          const aggregated = await aggregateStreamToResponse(upstreamResponse.body, attemptModel, aliases);
          const bodyJson = JSON.stringify(aggregated);
          res.writeHead(200, {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(bodyJson),
            "access-control-allow-origin": "*",
          });
          return res.end(bodyJson);
        }

        let data = await upstreamResponse.text();
        if (aliases) {
          data = restoreToolAliases(data, aliases);
        }
        res.writeHead(upstreamResponse.status, {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
        });
        return res.end(data);
      }
      } catch (err) {
        if (!(err instanceof UpstreamFailover)) {
          log("error", "Proxy execution error", { error: err.message, stack: err.stack });
          return sendJsonError(res, 502, `Proxy error: ${err.message}`, "api_error");
        }

        const kind = err.triage?.kind ?? "other";
        const retriable = shouldFailover({ kind, status: err.status });
        log("warn", "Upstream refused this model", {
          upstream,
          model: attemptModel,
          status: err.status,
          kind,
          retriable,
          attempt: attemptIndex + 1,
          attempts: attempts.length,
        });

        // Non-retriable (egress IP flag, deterministic 4xx) or nothing left to try:
        // surface the upstream's own answer, with an honest wait hint when it is quota.
        if (!retriable || isLastAttempt) {
          const retrySec = soonestQuotaRetrySeconds({ upstream });
          if (retrySec > 0) res.setHeader("Retry-After", String(retrySec));
          return sendJsonError(res, err.status, `${err.scope}: ${err.errText}`, "api_error");
        }
        // Retriable and attempts remain: fall through to the next model.
      }
    }
  }

  // Not Found
  return sendJsonError(res, 404, `Endpoint ${pathname} not found`, "invalid_request_error");
}
