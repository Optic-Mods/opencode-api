import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import { log } from "../utils/logger.js";

/**
 * Catalog cache on disk.
 *
 * Live-discovery format:
 *   { fetchedAt, models: [ { id, name, source, contextWindow, maxTokens, ... } ], families: {} }
 *
 * Storing full definitions (not bare ids) means an offline start still serves
 * the last known live catalog, with limits and capabilities intact.
 */

export function getCacheFilePath() {
  return path.join(config.dataDir, "models-cache.json");
}

function isValidModel(model) {
  return Boolean(model) && typeof model === "object" && typeof model.id === "string" && model.id.length > 0;
}

function sanitizeFamilies(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const [key, target] of Object.entries(value)) {
    if (typeof key === "string" && key && typeof target === "string" && target) out[key] = target;
  }
  return out;
}

export function loadCatalogCache() {
  const filePath = getCacheFilePath();
  try {
    if (!fs.existsSync(filePath)) return { fetchedAt: 0 };
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { fetchedAt: 0 };

    const fetchedAt = typeof raw.fetchedAt === "number" ? raw.fetchedAt : 0;

    const models = Array.isArray(raw.models) && raw.models.length > 0 && raw.models.every(isValidModel)
      ? raw.models
      : null;

    // A cache without definitions carries nothing we can serve: the curated-era
    // format only stored id arrays, so it is treated as "nothing cached" and the
    // caller falls back to live discovery (or the offline seed).
    if (!models) return { fetchedAt };

    return { fetchedAt, models, families: sanitizeFamilies(raw.families) };
  } catch (err) {
    log("debug", "Could not read model cache file", { error: err.message });
    return { fetchedAt: 0 };
  }
}

export function saveCatalogCache(data) {
  const filePath = getCacheFilePath();
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpFile = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmpFile, filePath);
  } catch (err) {
    log("warn", "Model catalog cache save failed", { error: err.message });
  }
}
