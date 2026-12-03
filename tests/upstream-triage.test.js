import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startServer, stopServer } from "../src/server.js";
import { getLocalApiKey } from "../src/auth/local-auth.js";
import { config } from "../src/config.js";
import { upstreamHealth } from "../src/proxy/upstream-health.js";
import { setRelayEnabled, getRelayStats } from "../src/proxy/relay.js";

const quota429 =
  '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}';
const ipFlag403 =
  '{"type":"error","error":{"type":"FreeTierError","message":"OpenCode\'s free models aren\'t available from your current network because we\'ve detected abusive traffic from this IP address."}}';

test("Upstream triage - quota fails over, egress flags fail fast", async (t) => {
  /** Model each upstream hit was for, in call order. */
  const hitModels = [];
  let mode = "quota";

  const mockUpstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      try {
        hitModels.push(JSON.parse(raw).model);
      } catch {
        hitModels.push(null);
      }
      if (mode === "quota") {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "120" });
        res.end(quota429);
        return;
      }
      res.writeHead(403, { "content-type": "application/json" });
      res.end(ipFlag403);
    });
  });

  await new Promise((resolve) => mockUpstream.listen(18996, "127.0.0.1", resolve));

  const originalInference = config.upstreamOpenCodeInference;
  config.upstreamOpenCodeInference = "http://127.0.0.1:18996/inference/v1";

  const { server, port, host } = await startServer(18992);
  const baseUrl = `http://${host}:${port}`;
  const apiKey = getLocalApiKey();

  // Quota/egress cooldowns are only recorded from direct egress, so pin the relay off:
  // a persisted relay-state.json must not change the expectation.
  const relayWasEnabled = getRelayStats().enabled;
  setRelayEnabled(false);
  upstreamHealth.reset();

  t.after(async () => {
    await stopServer(server);
    await new Promise((resolve) => mockUpstream.close(resolve));
    config.upstreamOpenCodeInference = originalInference;
    setRelayEnabled(relayWasEnabled);
    upstreamHealth.reset();
  });

  const post = (model) =>
    fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
    });

  // 1. A quota 429 is a PER-MODEL refusal, so the request is replayed on other models
  //    instead of being handed to the client.
  const firstStart = hitModels.length;
  const first = await post("beam-free");
  assert.equal(first.status, 429, "every model refused, so the client still gets a 429");
  assert.equal(hitModels[firstStart], "beam-free", "the requested model is tried first");
  assert.equal(
    hitModels.length - firstStart,
    config.failoverAttempts,
    "it should have walked the whole failover budget",
  );
  assert.ok(Number(first.headers.get("retry-after")) > 0, "an exhausted pool needs a wait hint");
  assert.equal(upstreamHealth.cooldown("opencode", "beam-free")?.kind, "quota");

  // 2. The burned model is now cooling, so it is skipped — the upstream is never asked for it
  //    again, but other models still get tried (a cooldown is not a request failure).
  const secondStart = hitModels.length;
  const second = await post("beam-free");
  assert.equal(second.status, 429);
  assert.ok(hitModels.length > secondStart, "failover must still try the remaining models");
  assert.ok(
    !hitModels.slice(secondStart).includes("beam-free"),
    "a model in quota cooldown must not be replayed upstream",
  );

  // 3. A model that is not cooling is still tried first. Reset first: the batches above
  //    burned several models, and this step is about ordering when nothing is cooling.
  upstreamHealth.reset();
  const otherStart = hitModels.length;
  const other = await post("big-pickle");
  assert.equal(other.status, 429);
  assert.equal(hitModels[otherStart], "big-pickle", "an unaffected model must reach the upstream first");

  // 4. An IP flag is not a per-model problem: every model on this egress shares it, so it must
  //    fail fast instead of burning the whole attempt budget.
  mode = "ip-flagged";
  upstreamHealth.reset();

  const flagStart = hitModels.length;
  const flagged = await post("big-pickle");
  assert.equal(flagged.status, 403);
  assert.equal(
    hitModels.length - flagStart,
    1,
    "an egress IP flag must not be replayed across models",
  );

  const afterFlagStart = hitModels.length;
  const afterFlag = await post("beam-free");
  assert.equal(afterFlag.status, 503);
  assert.equal(hitModels.length, afterFlagStart, "egress cooldown must cover every model");
  const flagBody = await afterFlag.json();
  assert.equal(flagBody.error?.code, "egress_ip_flagged");
  assert.match(flagBody.error?.message, /relay/i);
});
