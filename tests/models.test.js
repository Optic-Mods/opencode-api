import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  getAliveCatalog,
  findModel,
  modelsFromCache,
  resolveCatalog,
  buildLiveCatalog,
  getProviderFor,
} from "../src/catalog/discovery.js";
import {
  OPENCODE_MODELS,
  KILO_MODELS,
  ALL_KNOWN_MODELS,
  KILO_MODEL_IDS,
  OPENCODE_MODEL_IDS,
  OPENCODE_RESPONSES_MODELS,
} from "../src/catalog/definitions.js";
import { loadCatalogCache, saveCatalogCache } from "../src/catalog/cache.js";
import { config } from "../src/config.js";

const fixture = (name) =>
  JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

const readFixtures = () => ({
  zen: fixture("zen-models.sample.json"),
  apiJson: fixture("opencode-api.sample.json"),
  kilo: fixture("kilo-models.sample.json"),
});

test("Catalog - curated seed list stays internally consistent", () => {
  assert.equal(OPENCODE_MODELS.length, 11);
  assert.equal(KILO_MODELS.length, 8);
  assert.equal(ALL_KNOWN_MODELS.length, 19);

  const ids = ALL_KNOWN_MODELS.map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length, "Model ids must be unique");
  assert.equal(OPENCODE_MODEL_IDS.size, OPENCODE_MODELS.length);
  assert.equal(KILO_MODEL_IDS.size, KILO_MODELS.length);

  for (const model of ALL_KNOWN_MODELS) {
    assert.ok(model.source === "opencode" || model.source === "kilo");
    assert.ok(model.contextWindow > 0, `${model.id} needs a context window`);
    assert.ok(model.maxTokens > 0, `${model.id} needs an output limit`);
  }
});

test("Catalog - seed list excludes ids that are known-dead upstream", () => {
  const dropped = [
    "minimax-m3.1-flash-free",
    "cat-jam-free",
    "muse-spark-1.3-contributor-free",
    "pulse-alpha-free",
    "stealth/cat-jam",
    "recursive/flint-v1.0:free",
    "nvidia/nemotron-3.5-content-safety:free",
  ];
  for (const id of dropped) {
    assert.equal(
      ALL_KNOWN_MODELS.some((m) => m.id === id),
      false,
      `Dropped model ${id} must not be registered`,
    );
  }
  // muse-spark class is gone, so nothing is pinned to the Responses endpoint
  assert.equal(OPENCODE_RESPONSES_MODELS.size, 0);
});

test("Catalog - resolveCatalog prefers live, then cache, then seed", () => {
  const live = { models: [{ id: "live-a", source: "opencode" }], families: { a: "live-a" } };
  const cache = { fetchedAt: 1, models: [{ id: "cached-a", source: "kilo" }], families: {} };

  // 1. live wins
  const fromLive = resolveCatalog({ fetched: live, cache });
  assert.equal(fromLive.origin, "live");
  assert.deepEqual(fromLive.models.map((m) => m.id), ["live-a"]);
  assert.equal(fromLive.families.a, "live-a");

  // 2. no live result -> cached live catalog
  const fromCache = resolveCatalog({ fetched: null, cache });
  assert.equal(fromCache.origin, "cache");
  assert.deepEqual(fromCache.models.map((m) => m.id), ["cached-a"]);

  // 3. nothing at all -> curated offline seed
  const fromSeed = resolveCatalog({});
  assert.equal(fromSeed.origin, "seed");
  assert.equal(fromSeed.models.length, 19);

  // an empty/malformed live result must not win
  assert.equal(resolveCatalog({ fetched: { models: [] }, cache }).origin, "cache");
  assert.equal(resolveCatalog({ fetched: { models: "nope" }, cache }).origin, "cache");
});

test("Catalog - modelsFromCache returns cached definitions only", () => {
  const cache = {
    fetchedAt: 123,
    models: [
      { id: "big-pickle", name: "Big Pickle", source: "opencode", contextWindow: 200000, maxTokens: 32000 },
    ],
    families: {},
  };
  assert.deepEqual(modelsFromCache(cache).map((m) => m.id), ["big-pickle"]);
  // No definitions cached => the offline seed, matching pre-cache behaviour
  assert.equal(modelsFromCache({ fetchedAt: 0 }).length, 19);
});

test("Catalog - live discovery overrides the curated list", () => {
  const built = buildLiveCatalog(readFixtures());
  const liveIds = built.models.map((m) => m.id);

  // The curated list contains ids the live catalog no longer serves...
  assert.ok(ALL_KNOWN_MODELS.some((m) => m.id === "beam-free"));
  assert.equal(liveIds.includes("beam-free"), false, "stale curated id must not survive live discovery");

  // ...so the served catalog is the live one, not the curated one.
  const resolved = resolveCatalog({ fetched: built });
  assert.equal(resolved.origin, "live");
  assert.deepEqual(
    resolved.models.map((m) => m.id),
    liveIds,
  );
  assert.notEqual(resolved.models.length, ALL_KNOWN_MODELS.length);
  assert.ok(resolved.models.some((m) => m.id === "big-pickle"), "live zen model must be served");
  assert.ok(resolved.models.some((m) => m.id === "kilo-auto/free"), "live kilo model must be served");
});

test("Catalog - cache round-trips live definitions and ignores the legacy format", (t) => {
  const originalDataDir = config.dataDir;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-catalog-"));
  config.dataDir = tmpDir;
  t.after(() => {
    config.dataDir = originalDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const built = buildLiveCatalog(readFixtures());
  saveCatalogCache({ fetchedAt: Date.now(), models: built.models, families: built.families });

  const loaded = loadCatalogCache();
  assert.deepEqual(loaded.models.map((m) => m.id), built.models.map((m) => m.id));
  assert.equal(loaded.families["mimo-flash-free"], "mimo-v2.6-flash-free");
  assert.deepEqual(modelsFromCache(loaded).map((m) => m.id), built.models.map((m) => m.id));

  // Legacy curated-era format (bare id arrays) carries no definitions.
  saveCatalogCache({ fetchedAt: 42, opencode: ["beam-free"], kilo: ["kilo-auto/free"] });
  const legacy = loadCatalogCache();
  assert.equal(legacy.models, undefined);
  assert.equal(legacy.fetchedAt, 42);

  // Malformed files are tolerated.
  fs.writeFileSync(path.join(tmpDir, "models-cache.json"), "{not json");
  assert.equal(loadCatalogCache().fetchedAt, 0);
});

test("Catalog - findModel resolves curated ids, misses cleanly", () => {
  const catalog = getAliveCatalog();
  assert.ok(catalog.length > 0);

  const beam = findModel("beam-free");
  assert.ok(beam);
  assert.equal(beam.source, "opencode");
  assert.equal(beam.contextWindow, 1_048_576);

  const deepseek = findModel("deepseek-v4.1-flash-free");
  assert.ok(deepseek);
  assert.equal(deepseek.contextWindow, 320_000);
  assert.equal(deepseek.maxTokens, 64_000);

  const kiloAuto = findModel("kilo-auto/free");
  assert.ok(kiloAuto);
  assert.equal(kiloAuto.source, "kilo");

  assert.equal(findModel("non-existent-model"), null);
  assert.equal(findModel(""), null);
  assert.equal(findModel(null), null);
});

test("Catalog - getProviderFor routes by live source and by id shape", () => {
  // catalogued ids use their discovered source
  assert.equal(getProviderFor("kilo-auto/free"), "kilo");
  assert.equal(getProviderFor("beam-free"), "opencode");
  // uncatalogued but namespaced ids belong to Kilo
  assert.equal(getProviderFor("some-vendor/brand-new-model:free"), "kilo");
  // everything else defaults to zen
  assert.equal(getProviderFor("uncatalogued-dashed-id"), "opencode");
});
