import path from "node:path";
import { homedir } from "node:os";

const home = homedir();
const defaultDataDir = path.join(home, ".opencode-to-api");

export const config = {
  version: "1.6.0",
  port: Number(process.env.PORT || process.env.BANSOS_PORT) || 18080,
  portMaxAttempts: 20,
  host: process.env.HOST || process.env.BANSOS_HOST || "127.0.0.1",
  dataDir: process.env.DATA_DIR || process.env.BANSOS_DATA_DIR || defaultDataDir,
  localApiKey: (process.env.LOCAL_API_KEY || process.env.BANSOS_API_KEY || "sk-2004").trim(),
  debug: process.env.DEBUG === "1" || process.env.BANSOS_DEBUG === "1",
  // The Android app ships a native Kotlin dashboard and passes SERVE_WEB=0, so the browser
  // GUI is not served on-device. Web deployments (Vercel) keep it enabled by default.
  serveWeb: process.env.SERVE_WEB !== "0",
  // Default reasoning effort injected into requests that don't specify one. Set at runtime by
  // the dashboard (POST /reasoning on the control API), seeded from the environment here.
  defaultReasoningEffort: (process.env.REASONING_EFFORT || "").trim().toLowerCase(),
  upstreamOpenCode: process.env.UPSTREAM_OPENCODE || "https://opencode.ai",
  upstreamOpenCodeInference: process.env.UPSTREAM_OPENCODE_INFERENCE || "https://opencode.ai/inference/v1",
  upstreamOpenCodeCatalog: process.env.UPSTREAM_OPENCODE_CATALOG || "https://opencode.ai/zen/v1",
  opencodeCatalogApi: process.env.OPENCODE_CATALOG_URL || "https://models.opencode.ai/api.json",
  kiloChatUrl: process.env.KILO_CHAT_URL || "https://api.kilo.ai/api/gateway/chat/completions",
  kiloModelsUrl: process.env.KILO_MODELS_URL || "https://api.kilo.ai/api/gateway/models",
  opencodeUaEnv: "BANSOS_OPENCODE_UA",
  opencodeUaFallback: "opencode/dev/0.0.0-dev-202610272228/opencode",
  timeoutMs: Number(process.env.TIMEOUT_MS) || 300_000,
  relayMaxTokens: 131_072,
  // How many free models one request may try before giving up. The upstream meters its free
  // budget per model, so a burned model must not fail the call (see src/proxy/model-failover.js).
  failoverAttempts: Number(process.env.FAILOVER_ATTEMPTS) || 3,
};
