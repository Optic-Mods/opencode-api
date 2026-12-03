import { config } from "../config.js";
import { log } from "../utils/logger.js";
import { ALL_KNOWN_MODELS } from "./definitions.js";
import { loadCatalogCache, saveCatalogCache } from "./cache.js";
import { opencodeHeaders } from "../adapters/opencode-zen.js";
import { kiloHeaders } from "../adapters/kilo.js";

/**
 * Model catalog.
 *
 * The catalog is *discovered live* from the providers on every start and the
 * result is cached to disk:
 *
 *   1. live   — Zen `/zen/v1/models` + `models.opencode.ai/api.json` + Kilo
 *               `/api/gateway/models`, merged by `buildLiveCatalog()`.
 *   2. cache  — the last live result, so an offline start still serves a real
 *               catalog (limits/capabilities included).
 *   3. seed   — `ALL_KNOWN_MODELS` from definitions.js, a last-resort offline
 *               seed for a first run with no network and no cache.
 *
 * Free-ness is decided by the providers, not by our own list:
 *   - Zen: zero-cost AND `status !== "deprecated"` AND `tool_call !== false`
 *          AND actually present in the live `/zen/v1/models` list.
 *   - Kilo: the gateway's own `isFree: true` flag (some free ids carry no
 *          `:free` suffix — e.g. `kilo-auto/free`, `openrouter/free`).
 */

let aliveCatalog = [];
let cachedFamilies = {};
let catalogOrigin = "seed";

export function isTrustedCatalogBaseUrl(url) {
  return typeof url === "string" && /^https:\/\/([a-z0-9-]+\.)*opencode\.ai(\/|$)/i.test(url);
}

function toPositiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function normalizeInput(value) {
  if (!Array.isArray(value)) return ["text"];
  const kindByPrefix = [
    ["image/", "image"],
    ["audio/", "audio"],
    ["video/", "video"],
  ];
  const out = [];
  for (const raw of value) {
    if (typeof raw !== "string" || raw.length === 0) continue;
    const hit = kindByPrefix.find(([prefix]) => raw.startsWith(prefix));
    out.push(hit ? hit[1] : raw);
  }
  const unique = [...new Set(out)];
  return unique.length > 0 ? unique : ["text"];
}

/**
 * Zero-cost test that understands both upstream cost shapes:
 *   - api.json  : flat      `cost.input` / `cost.output`
 *   - /models   : nested    `cost.text.input.price` / `cost.text.output.price`
 * Both sides must be exactly 0 for a shape to count; a missing field means the
 * shape simply does not apply (so the other one still gets a chance).
 */
export function isZeroCost(apiEntry, zenEntry) {
  const flat = Number(apiEntry?.cost?.input) === 0 && Number(apiEntry?.cost?.output) === 0;
  const nested =
    Number(zenEntry?.cost?.text?.input?.price) === 0 &&
    Number(zenEntry?.cost?.text?.output?.price) === 0;
  return flat || nested;
}

/**
 * Parses `models.opencode.ai/api.json`. Kept as a standalone, exported helper
 * because it is the richest fact source (limits, reasoning, deprecation).
 */
export function parseCatalogData(json) {
  const out = {};
  const oc = json?.opencode;
  if (!oc || typeof oc !== "object") return out;
  const api = typeof oc.api === "string" ? oc.api.replace(/\/+$/, "") : null;
  if (api && isTrustedCatalogBaseUrl(api)) {
    out.catalogBase = api;
    out.chatUrl = `${api}/chat/completions`;
    if (api.endsWith("/v1")) out.responsesUrl = `${api}/responses`;
  }

  const freeModels = [];
  const modelFacts = {};
  const families = {};

  for (const [id, m] of Object.entries(oc.models || {})) {
    const zeroCost = isZeroCost(m, m);
    const deprecated = m?.status === "deprecated";
    const usable = m?.tool_call !== false;
    const key = id.toLowerCase();

    if (zeroCost && !deprecated && usable) {
      freeModels.push(id);
    }

    if (typeof m?.reasoning === "boolean") {
      modelFacts[key] = {
        reasoning: m.reasoning,
        maxOutput: Number(m?.limit?.output) > 0 ? Number(m.limit.output) : null,
        contextWindow: Number(m?.limit?.context) > 0 ? Number(m.limit.context) : null,
      };
    }

    const family = typeof m?.family === "string" ? m.family.trim().toLowerCase() : "";
    if (family && zeroCost && !deprecated && usable && !families[family]) {
      families[family] = id;
    }
  }

  if (freeModels.length > 0) out.freeModels = freeModels;
  if (Object.keys(modelFacts).length > 0) out.modelFacts = modelFacts;
  if (Object.keys(families).length > 0) out.modelFamilies = families;

  return out;
}

/**
 * Zen entry -> internal model shape.
 * `facts` is the matching api.json entry (may be null); it backfills anything
 * the live `/models` list does not expose (notably deprecation + limits).
 */
function mapZenModel(entry, facts) {
  const reasoning =
    typeof facts?.reasoning === "boolean"
      ? facts.reasoning
      : Boolean(entry?.capabilities?.reasoning?.supported);

  return {
    id: entry.id,
    name: typeof entry.name === "string" && entry.name ? entry.name : facts?.name ?? entry.id,
    reasoning,
    contextWindow: toPositiveInt(entry?.limit?.context) || toPositiveInt(facts?.limit?.context),
    maxTokens: toPositiveInt(entry?.limit?.output) || toPositiveInt(facts?.limit?.output),
    api: "openai-completions",
    input: normalizeInput(entry?.modalities?.input ?? facts?.modalities?.input),
    source: "opencode",
  };
}

/** Kilo gateway entry -> internal model shape. */
function mapKiloModel(entry) {
  const reasoning =
    Array.isArray(entry?.supported_parameters) && entry.supported_parameters.includes("reasoning");

  const model = {
    id: entry.id,
    name: typeof entry.name === "string" && entry.name ? entry.name : entry.id,
    reasoning,
    contextWindow:
      toPositiveInt(entry?.top_provider?.context_length) || toPositiveInt(entry?.context_length),
    maxTokens: toPositiveInt(entry?.top_provider?.max_completion_tokens),
    api: "openai-completions",
    input: normalizeInput(entry?.architecture?.input_modalities),
    source: "kilo",
  };
  // Kilo reasoning models speak the OpenRouter-style `reasoning` field.
  if (reasoning) model.thinkingFormat = "openrouter";
  return model;
}

/**
 * Pure merge of the three raw payloads into the catalog. No network access, so
 * it is fully unit-testable offline.
 *
 * @param {{zen?: any, apiJson?: any, kilo?: any}} payloads
 * @returns {{models: Array<object>, families: Record<string, string>}}
 */
export function buildLiveCatalog({ zen = null, apiJson = null, kilo = null } = {}) {
  const models = [];
  const families = {};
  const seen = new Set();
  const apiModels = apiJson?.opencode?.models ?? {};
  const zenList = Array.isArray(zen?.data) ? zen.data.filter((e) => e && typeof e.id === "string") : [];

  // When the live Zen list is unavailable the api.json facts alone become the
  // candidate set, so a partial upstream outage does not wipe the provider.
  const zenCandidates = zenList.length > 0
    ? zenList
    : Object.entries(apiModels)
        .filter(([, m]) => Boolean(m) && typeof m === "object")
        .map(([id, m]) => ({ ...m, id: typeof m.id === "string" ? m.id : id }));

  for (const entry of zenCandidates) {
    const id = entry?.id;
    if (typeof id !== "string" || !id || seen.has(id)) continue;

    const facts = apiModels[id] ?? null;
    if (!isZeroCost(facts, entry)) continue;
    if (facts?.status === "deprecated") continue;
    if (facts?.tool_call === false) continue;
    // Guard against listing non-chat endpoints (embeddings/images) as chat models.
    if (typeof entry?.type === "string" && entry.type !== "chat") continue;

    models.push(mapZenModel(entry, facts));
    seen.add(id);

    const family =
      typeof entry?.family === "string" && entry.family.trim()
        ? entry.family.trim().toLowerCase()
        : typeof facts?.family === "string" && facts.family.trim()
          ? facts.family.trim().toLowerCase()
          : "";
    if (family && !families[family]) families[family] = id;
  }

  // KiloCode Gateway: free-ness comes from the gateway's own flag.
  const kiloList = Array.isArray(kilo?.data) ? kilo.data : [];
  for (const entry of kiloList) {
    const id = entry?.id;
    if (typeof id !== "string" || !id || seen.has(id)) continue;
    if (entry?.isFree !== true) continue;
    models.push(mapKiloModel(entry));
    seen.add(id);
  }

  return { models, families };
}

export async function fetchOpenCodeCatalogApi() {
  try {
    const res = await fetch(config.opencodeCatalogApi, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    log("debug", "Failed fetching OpenCode catalog API", { error: err.message });
    return null;
  }
}

/** Live Zen model list (`/zen/v1/models`) — what the provider serves right now. */
export async function fetchOpenCodeCatalog() {
  try {
    const res = await fetch(`${config.upstreamOpenCodeCatalog}/models`, {
      headers: opencodeHeaders(true),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    log("debug", "Failed fetching OpenCode catalog", { error: err.message });
    return null;
  }
}

/** Live KiloCode Gateway model list. */
export async function fetchKiloCatalog() {
  try {
    const res = await fetch(config.kiloModelsUrl, {
      headers: kiloHeaders(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (err) {
    log("debug", "Failed fetching Kilo catalog", { error: err.message });
    return null;
  }
}

/**
 * Pure fallback chain: live result -> cached live result -> curated seed.
 * @returns {{models: Array<object>, families: Record<string, string>, origin: string}}
 */
export function resolveCatalog({ fetched = null, cache = null } = {}) {
  if (Array.isArray(fetched?.models) && fetched.models.length > 0) {
    return { models: fetched.models, families: fetched.families ?? {}, origin: "live" };
  }
  if (Array.isArray(cache?.models) && cache.models.length > 0) {
    return { models: cache.models, families: cache.families ?? {}, origin: "cache" };
  }
  return { models: ALL_KNOWN_MODELS, families: {}, origin: "seed" };
}

/** Definitions recoverable from a cache object (empty when nothing usable). */
export function modelsFromCache(cache) {
  return resolveCatalog({ fetched: null, cache }).models;
}

export async function refreshCatalogCache() {
  const [zen, kilo, apiJson] = await Promise.all([
    fetchOpenCodeCatalog(),
    fetchKiloCatalog(),
    fetchOpenCodeCatalogApi(),
  ]);

  const built = buildLiveCatalog({ zen, apiJson, kilo });

  if (built.models.length === 0) {
    log("warn", "Live catalog discovery returned nothing; keeping current catalog");
    return null;
  }

  const next = { fetchedAt: Date.now(), models: built.models, families: built.families };
  saveCatalogCache(next);
  aliveCatalog = next.models;
  cachedFamilies = next.families;
  catalogOrigin = "live";
  return next;
}

export async function initCatalog() {
  const cached = loadCatalogCache();
  const initial = resolveCatalog({ fetched: null, cache: cached });
  aliveCatalog = initial.models;
  cachedFamilies = initial.families;
  catalogOrigin = initial.origin;

  if (initial.origin === "cache") {
    // Serve the cached catalog instantly, then refresh in the background.
    refreshCatalogCache().catch(() => {});
  } else {
    // Nothing usable cached yet: wait for discovery before serving.
    try {
      await refreshCatalogCache();
    } catch (err) {
      log("debug", "Catalog discovery failed, using offline seed", { error: err.message });
    }
  }

  if (aliveCatalog.length === 0) {
    aliveCatalog = ALL_KNOWN_MODELS;
    catalogOrigin = "seed";
  }

  log("info", `Catalog loaded with ${aliveCatalog.length} active models (origin: ${catalogOrigin})`);
  return aliveCatalog;
}

export function getCatalogOrigin() {
  return catalogOrigin;
}

export function getAliveCatalog() {
  if (!aliveCatalog || aliveCatalog.length === 0) {
    aliveCatalog = ALL_KNOWN_MODELS;
  }
  return aliveCatalog;
}

export function findModel(modelId) {
  if (!modelId || typeof modelId !== "string") return null;
  const catalog = getAliveCatalog();
  const direct = catalog.find((m) => m.id === modelId);
  if (direct) return direct;

  const lower = modelId.toLowerCase();
  const targetId = cachedFamilies[lower];
  if (targetId) {
    return catalog.find((m) => m.id === targetId) || null;
  }
  return null;
}

/**
 * Which upstream serves this model id. Falls back to the id shape for ids that
 * were never catalogued: Kilo ids are namespaced (`vendor/model[:free]`).
 */
export function getProviderFor(modelId) {
  const model = findModel(modelId);
  if (model?.source) return model.source;
  if (typeof modelId === "string" && modelId.includes("/")) return "kilo";
  return "opencode";
}
