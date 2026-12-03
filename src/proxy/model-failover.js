/**
 * Model resolution + quota failover.
 *
 * Two problems this solves, both visible from the outside:
 *
 * 1. `429 FreeUsageLimitError` / "is temporarily rate-limited upstream ... tpm_rate_limit_exceeded".
 *    The free budget is metered **per model**, so one burned model must not fail the whole
 *    request: the next free model answers the same payload. This module orders the models
 *    worth trying; the router walks that list until one answers.
 *
 * 2. Which models exist at all must come from the live catalog, not a hard-coded list that
 *    goes stale whenever upstream retires a model. `src/catalog/discovery.js` owns that; this
 *    module only decides *in which order* to try them.
 *
 * The virtual model id `auto` (aliases: `free`, `auto-free`, `default`, …) means "any free
 * model with quota left", so a client never has to know the current upstream model names.
 */
import { getAliveCatalog, findModel } from "../catalog/discovery.js";
import { AUTO_MODEL_IDS } from "../catalog/definitions.js";
import { upstreamHealth } from "./upstream-health.js";

export { AUTO_MODEL_IDS };

/** Advertised through /v1/models (appended, never first, so clients that blindly pick index
 * 0 keep their previous model). */
export const AUTO_MODEL_ENTRY = {
  id: "auto",
  object: "model",
  created: 1700000000,
  owned_by: "opencode",
  permission: [],
  context_window: 200_000,
  max_tokens: 32_000,
  reasoning: false,
  description:
    "Auto-selects any free model whose quota is not exhausted, and fails over to the next one on a quota 429.",
};

/** @param {unknown} modelId */
export function isAutoModel(modelId) {
  return typeof modelId === "string" && AUTO_MODEL_IDS.has(modelId.trim().toLowerCase());
}

/** Round-robin cursor so concurrent requests spread across free models instead of all
 *  hammering the same "first" one into a quota wall. */
let rotation = 0;

/**
 * Ordered list of upstream model ids to try for one client request.
 *
 * @param {object} opts
 * @param {string} opts.requestedModel client-supplied model id (may be `auto`)
 * @param {"opencode"|"kilo"} [opts.upstream]
 * @param {number} [opts.max] hard cap on attempts (quota failover budget)
 * @param {number} [opts.now]
 * @param {boolean} [opts.allowFallback] false → only the requested model
 * @param {((id: string) => boolean)|null} [opts.isModelEnabled]
 * @returns {string[]}
 */
export function planModelAttempts({
  requestedModel,
  upstream = "opencode",
  max = 3,
  now = Date.now(),
  allowFallback = true,
  isModelEnabled = null,
}) {
  const auto = isAutoModel(requestedModel);
  // Client spellings are canonicalized here ("deepseek", "opencode/beam-free", "beam") so the
  // upstream always receives a real id.
  const canonical = auto ? requestedModel : (findModel(requestedModel)?.id ?? requestedModel);
  if (!auto && !allowFallback) return [canonical];

  const catalog = getAliveCatalog().filter((m) => m.source === upstream);
  const ordered = [];
  const push = (id) => {
    if (id && !ordered.includes(id)) ordered.push(id);
  };

  if (!auto) {
    // A model in quota cooldown is skipped: the upstream already told us it would refuse it,
    // so spending a round trip on it is pure latency. An unknown id is still tried first —
    // the upstream may know a model that our last catalog refresh did not.
    const known = catalog.some((m) => m.id === canonical);
    const cooling = upstreamHealth.cooldown(upstream, canonical, now) !== null;
    if (!known || !cooling) push(canonical);
  }

  const enabled = typeof isModelEnabled === "function" ? isModelEnabled : () => true;
  const healthy = catalog
    .map((m) => m.id)
    .filter((id) => enabled(id) && !upstreamHealth.cooldown(upstream, id, now));
  if (healthy.length > 0) {
    const start = healthy.length > 1 ? rotation % healthy.length : 0;
    for (let i = 0; i < healthy.length; i++) push(healthy[(start + i) % healthy.length]);
  }
  rotation = (rotation + 1) % 1_000_000;

  // Every model is cooling down (or the catalog is empty): still surface the requested id so
  // the caller gets the upstream's own error instead of an invented one.
  if (ordered.length === 0) {
    if (!auto) push(canonical);
    for (const m of catalog) if (enabled(m.id)) push(m.id);
  }

  return ordered.slice(0, Math.max(1, max));
}

/**
 * Should the same request be replayed on the next model?
 *
 * Only quota (429 — a burned per-model budget) and "model is gone" answers are worth another
 * model. An IP flag (403 abusive traffic) is an egress problem every model shares, and a
 * shape-gate 403 is deterministic, so retrying those only deepens the flag.
 *
 * @param {{ kind: string, status?: number }} opts
 */
export function shouldFailover({ kind, status }) {
  if (kind === "quota") return true;
  if (kind === "unavailable") return true;
  if (status === 404) return true;
  if (status === 502 || status === 503 || status === 504) return true;
  return false;
}

/**
 * Seconds until the earliest free model becomes usable again — used to build an honest
 * `Retry-After` when every model is exhausted.
 *
 * Returns 0 as soon as one catalog model has no cooldown at all (failover can still serve the
 * request). Non-quota cooldowns are skipped when picking the hint: an egress park is not a
 * quota countdown.
 */
export function soonestQuotaRetrySeconds({ upstream = "opencode", now = Date.now() } = {}) {
  const catalog = getAliveCatalog().filter((m) => m.source === upstream);
  let soonest = null;
  for (const m of catalog) {
    const cd = upstreamHealth.cooldown(upstream, m.id, now);
    if (!cd) return 0;
    if (cd.kind !== "quota") continue;
    const secs = Math.ceil((cd.until - now) / 1000);
    if (soonest === null || secs < soonest) soonest = secs;
  }
  return soonest ?? 60;
}

/** Reset the rotation cursor (tests). */
export function resetRotation() {
  rotation = 0;
}
