import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  parseCatalogData,
  isTrustedCatalogBaseUrl,
  isZeroCost,
  buildLiveCatalog,
} from "../src/catalog/discovery.js";

const fixture = (name) =>
  JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

test("Catalog Discovery - isTrustedCatalogBaseUrl allows opencode.ai domains only", () => {
  assert.equal(isTrustedCatalogBaseUrl("https://opencode.ai/inference/openai/v1"), true);
  assert.equal(isTrustedCatalogBaseUrl("https://models.opencode.ai/api.json"), true);
  assert.equal(isTrustedCatalogBaseUrl("https://sub.domain.opencode.ai/"), true);
  assert.equal(isTrustedCatalogBaseUrl("https://evil.com/fake-opencode.ai"), false);
  assert.equal(isTrustedCatalogBaseUrl("http://insecure-opencode.ai"), false);
});

test("Catalog Discovery - isZeroCost understands both upstream cost shapes", () => {
  // api.json flat shape
  assert.equal(isZeroCost({ cost: { input: 0, output: 0 } }, null), true);
  // zen nested shape
  assert.equal(isZeroCost(null, { cost: { text: { input: { price: 0 }, output: { price: 0 } } } }), true);
  // either shape being zero is enough
  assert.equal(isZeroCost({ cost: { input: 0, output: 0 } }, { cost: {} }), true);
  // paid
  assert.equal(isZeroCost({ cost: { input: 5, output: 25 } }, null), false);
  assert.equal(isZeroCost(null, { cost: { text: { input: { price: 10 }, output: { price: 30 } } } }), false);
  // unknown
  assert.equal(isZeroCost(null, null), false);
  assert.equal(isZeroCost({}, {}), false);
});

test("Catalog Discovery - parseCatalogData extracts free models, facts, and families", () => {
  const sampleData = {
    opencode: {
      api: "https://opencode.ai/inference/openai/v1",
      models: {
        "beam-free": {
          cost: { input: 0, output: 0 },
          status: "active",
          tool_call: true,
          reasoning: true,
          family: "beam",
          limit: { context: 1048576, output: 131072 },
        },
        "mimo-v2.6-flash-free": {
          cost: { input: 0, output: 0 },
          status: "active",
          tool_call: true,
          reasoning: true,
          family: "mimo",
          limit: { context: 200000, output: 32000 },
        },
        "paid-model": {
          cost: { input: 0.05, output: 0.1 },
          status: "active",
          tool_call: true,
        },
        "deprecated-free": {
          cost: { input: 0, output: 0 },
          status: "deprecated",
          tool_call: true,
        },
      },
    },
  };

  const parsed = parseCatalogData(sampleData);
  assert.equal(parsed.catalogBase, "https://opencode.ai/inference/openai/v1");
  assert.equal(parsed.chatUrl, "https://opencode.ai/inference/openai/v1/chat/completions");
  assert.equal(parsed.responsesUrl, "https://opencode.ai/inference/openai/v1/responses");

  // Free models must only include zero-cost, non-deprecated models
  assert.deepEqual(parsed.freeModels, ["beam-free", "mimo-v2.6-flash-free"]);

  // Model facts must be extracted
  assert.equal(parsed.modelFacts["beam-free"].reasoning, true);
  assert.equal(parsed.modelFacts["beam-free"].maxOutput, 131072);
  assert.equal(parsed.modelFacts["beam-free"].contextWindow, 1048576);

  // Model family aliases must be extracted
  assert.equal(parsed.modelFamilies["beam"], "beam-free");
  assert.equal(parsed.modelFamilies["mimo"], "mimo-v2.6-flash-free");
});

test("Catalog Discovery - parseCatalogData handles the zen nested cost shape", () => {
  const parsed = parseCatalogData({
    opencode: {
      api: "https://opencode.ai/inference/openai/v1",
      models: {
        "nested-free": {
          cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          tool_call: true,
          reasoning: true,
          limit: { context: 1000, output: 100 },
        },
        "nested-paid": {
          cost: { text: { input: { price: 3 }, output: { price: 9 } } },
          tool_call: true,
        },
      },
    },
  });
  assert.deepEqual(parsed.freeModels, ["nested-free"]);
});

test("Catalog Discovery - buildLiveCatalog merges the three providers", () => {
  const built = buildLiveCatalog({
    zen: fixture("zen-models.sample.json"),
    apiJson: fixture("opencode-api.sample.json"),
    kilo: fixture("kilo-models.sample.json"),
  });

  assert.deepEqual(
    built.models.map((m) => m.id),
    [
      "big-pickle",
      "mimo-v2.6-flash-free",
      "kilo-auto/free",
      "openrouter/free",
      "nvidia/nemotron-3-ultra-550b-a55b:free",
    ],
  );

  // Zen facts + live limits, MIME modalities normalized to the project shape
  const mimo = built.models.find((m) => m.id === "mimo-v2.6-flash-free");
  assert.equal(mimo.source, "opencode");
  assert.equal(mimo.reasoning, true);
  assert.equal(mimo.contextWindow, 200000);
  assert.equal(mimo.maxTokens, 32000);
  assert.equal(mimo.name, "MiMo-V2.6-Flash Free");
  assert.deepEqual(mimo.input, ["text", "image", "audio", "video"]);

  const bigPickle = built.models.find((m) => m.id === "big-pickle");
  assert.equal(bigPickle.source, "opencode");
  assert.deepEqual(bigPickle.input, ["text"]);
  assert.equal(bigPickle.contextWindow, 200000);

  // Kilo: fields come from the gateway's own schema
  const kiloAuto = built.models.find((m) => m.id === "kilo-auto/free");
  assert.equal(kiloAuto.source, "kilo");
  assert.equal(kiloAuto.reasoning, true);
  assert.equal(kiloAuto.contextWindow, 256000);
  assert.equal(kiloAuto.maxTokens, 32768);
  assert.equal(kiloAuto.thinkingFormat, "openrouter");
  assert.deepEqual(kiloAuto.input, ["text"]);

  const openrouter = built.models.find((m) => m.id === "openrouter/free");
  assert.equal(openrouter.source, "kilo");
  assert.equal(openrouter.contextWindow, 200000);
  assert.deepEqual(openrouter.input, ["text", "image"]);

  const ultra = built.models.find((m) => m.id === "nvidia/nemotron-3-ultra-550b-a55b:free");
  assert.equal(ultra.maxTokens, 65536);
  assert.equal(ultra.contextWindow, 1000000);
});

test("Catalog Discovery - buildLiveCatalog excludes paid, deprecated and stale ids", () => {
  const built = buildLiveCatalog({
    zen: fixture("zen-models.sample.json"),
    apiJson: fixture("opencode-api.sample.json"),
    kilo: fixture("kilo-models.sample.json"),
  });
  const ids = new Set(built.models.map((m) => m.id));

  // Paid in the live zen list
  assert.equal(ids.has("claude-fable-5"), false, "paid zen model must be excluded");
  // Non-chat endpoint type
  assert.equal(ids.has("jev-1.13"), false, "non-chat zen model must be excluded");
  // Zero-cost in api.json but ABSENT from the live zen list => stale, not served
  assert.equal(ids.has("tidepool-alpha-free"), false, "stale zen id must not be resurrected");
  // Free but deprecated upstream
  assert.equal(ids.has("north-mini-code-free"), false, "deprecated model must be excluded");
  // Paid
  assert.equal(ids.has("claude-opus-4-8"), false, "paid model must be excluded");
  // Kilo isFree === false
  assert.equal(ids.has("kilo-auto/efficient"), false, "non-free kilo model must be excluded");
});

test("Catalog Discovery - buildLiveCatalog falls back to api.json when zen is down", () => {
  const built = buildLiveCatalog({
    zen: null,
    apiJson: fixture("opencode-api.sample.json"),
    kilo: null,
  });
  assert.deepEqual(
    built.models.map((m) => m.id),
    ["mimo-v2.6-flash-free", "big-pickle", "tidepool-alpha-free"],
  );
  // Deprecation and cost still gate correctly without the live list
  assert.equal(built.models.some((m) => m.id === "north-mini-code-free"), false);
  assert.equal(built.models.some((m) => m.id === "claude-opus-4-8"), false);
});

test("Catalog Discovery - buildLiveCatalog dedupes ids with zen winning", () => {
  const built = buildLiveCatalog({
    zen: {
      data: [
        {
          id: "shared-id",
          type: "chat",
          name: "Shared Zen",
          cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          limit: { context: 1000, output: 100 },
          modalities: { input: ["text"] },
        },
      ],
    },
    kilo: { data: [{ id: "shared-id", name: "Shared Kilo", isFree: true }] },
  });
  assert.equal(built.models.length, 1);
  assert.equal(built.models[0].source, "opencode");
  assert.equal(built.models[0].name, "Shared Zen");
});

test("Catalog Discovery - buildLiveCatalog family aliases come from live data", () => {
  const built = buildLiveCatalog({
    zen: fixture("zen-models.sample.json"),
    apiJson: fixture("opencode-api.sample.json"),
    kilo: fixture("kilo-models.sample.json"),
  });
  assert.equal(built.families["big-pickle"], "big-pickle");
  assert.equal(built.families["mimo-flash-free"], "mimo-v2.6-flash-free");
  // families of excluded models must not leak in
  assert.equal(built.families["north-mini-free"], undefined);
  assert.equal(built.families["claude-opus"], undefined);
});

test("Catalog Discovery - buildLiveCatalog tolerates empty/garbage payloads", () => {
  assert.deepEqual(buildLiveCatalog({}).models, []);
  assert.deepEqual(buildLiveCatalog({ zen: {}, apiJson: {}, kilo: {} }).models, []);
  assert.deepEqual(buildLiveCatalog({ zen: { data: "nope" }, apiJson: null, kilo: { data: [{}] } }).models, []);
});
