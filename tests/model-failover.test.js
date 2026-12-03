/**
 * Model failover: the fix for per-model free-quota exhaustion.
 *
 * The upstream meters its free budget PER MODEL, so one burned model must not fail the whole
 * request — the next free model answers the same payload. These tests pin the ordering rules
 * without touching the network.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  isAutoModel,
  planModelAttempts,
  shouldFailover,
  soonestQuotaRetrySeconds,
  resetRotation,
} from "../src/proxy/model-failover.js";
import { getAliveCatalog } from "../src/catalog/discovery.js";
import { upstreamHealth } from "../src/proxy/upstream-health.js";

test("isAutoModel recognizes the aliases but not real model ids", () => {
  for (const id of ["auto", "free", "auto-free", "default", "opencode/auto", "AUTO", " free "]) {
    assert.equal(isAutoModel(id), true, `${id} should be treated as auto`);
  }
  // `kilo-auto/free` is a REAL model id, not an alias.
  for (const id of ["kilo-auto/free", "beam-free", "", null, undefined, 42]) {
    assert.equal(isAutoModel(id), false, `${String(id)} should NOT be auto`);
  }
});

test("auto resolves to concrete catalog ids for the requested upstream", () => {
  resetRotation();
  const attempts = planModelAttempts({ requestedModel: "auto", upstream: "opencode", max: 3 });
  const catalogIds = new Set(
    getAliveCatalog().filter((m) => m.source === "opencode").map((m) => m.id),
  );

  assert.ok(attempts.length > 0, "auto must plan at least one attempt");
  assert.ok(attempts.length <= 3, "attempt count must respect the cap");
  for (const id of attempts) {
    assert.ok(catalogIds.has(id), `${id} is not a live opencode catalog id`);
  }
});

test("auto never plans a model that is in quota cooldown", () => {
  resetRotation();
  const catalog = getAliveCatalog().filter((m) => m.source === "opencode");
  if (catalog.length < 2) return; // nothing to rotate through in this fixture set

  const cooling = catalog[0].id;
  upstreamHealth.recordQuotaFailure("opencode", cooling, 60);
  try {
    const attempts = planModelAttempts({ requestedModel: "auto", upstream: "opencode", max: 5 });
    assert.ok(!attempts.includes(cooling), `${cooling} is cooling down and must be skipped`);
  } finally {
    upstreamHealth.reset();
  }
});

test("an unknown model is still tried first (the upstream may know it)", () => {
  const attempts = planModelAttempts({
    requestedModel: "totally-unknown-model-xyz",
    upstream: "opencode",
    max: 3,
  });
  assert.equal(attempts[0], "totally-unknown-model-xyz");
});

test("allowFallback:false pins the request to exactly one model", () => {
  assert.deepEqual(
    planModelAttempts({ requestedModel: "beam-free", allowFallback: false }),
    ["beam-free"],
  );
});

test("shouldFailover replays only answers another model could fix", () => {
  // Per-model quota and dead/overloaded models: worth another model.
  assert.equal(shouldFailover({ kind: "quota", status: 429 }), true);
  assert.equal(shouldFailover({ kind: "unavailable", status: 404 }), true);
  assert.equal(shouldFailover({ kind: "other", status: 502 }), true);
  assert.equal(shouldFailover({ kind: "other", status: 503 }), true);
  assert.equal(shouldFailover({ kind: "other", status: 504 }), true);

  // An IP flag is shared by every model, and a shape-gate 403 is deterministic:
  // replaying those only deepens the flag.
  assert.equal(shouldFailover({ kind: "ip-flagged", status: 403 }), false);
  assert.equal(shouldFailover({ kind: "other", status: 400 }), false);
  assert.equal(shouldFailover({ kind: "other", status: 401 }), false);
});

test("soonestQuotaRetrySeconds is 0 while any model is still usable", () => {
  upstreamHealth.reset();
  const seconds = soonestQuotaRetrySeconds({ upstream: "opencode" });
  assert.equal(seconds, 0, "with no cooldowns there is always a model to try");
});

test("soonestQuotaRetrySeconds reports the earliest quota reset when all are cooling", () => {
  upstreamHealth.reset();
  const catalog = getAliveCatalog().filter((m) => m.source === "opencode");
  if (catalog.length === 0) return;

  for (const m of catalog) upstreamHealth.recordQuotaFailure("opencode", m.id, 120);
  try {
    const seconds = soonestQuotaRetrySeconds({ upstream: "opencode" });
    assert.ok(seconds > 0, "every model is cooling, so the hint must be positive");
    assert.ok(seconds <= 120, `hint ${seconds}s should not exceed the recorded cooldown`);
  } finally {
    upstreamHealth.reset();
  }
});
