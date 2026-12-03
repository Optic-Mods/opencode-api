/**
 * The end-to-end guarantee behind the 429s: one model running out of free quota must not
 * fail the caller's request — the same payload is replayed on the next free model, and the
 * client sees a normal completion.
 */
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

test("a per-model quota 429 is served by the next model", async (t) => {
  /** Every model the mock upstream was asked for, in order. */
  const order = [];

  const mockUpstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const model = JSON.parse(raw).model;
      order.push(model);

      // First model is out of free quota; anything after it answers normally.
      if (order.length === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
        res.end(quota429);
        return;
      }

      // The real upstream always streams, and the opencode branch aggregates any body as SSE,
      // so the mock must speak SSE too (plain JSON here would aggregate to nothing).
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise((resolve) => mockUpstream.listen(18997, "127.0.0.1", resolve));

  const originalInference = config.upstreamOpenCodeInference;
  config.upstreamOpenCodeInference = "http://127.0.0.1:18997/inference/v1";

  const { server, port, host } = await startServer(18993);
  const baseUrl = `http://${host}:${port}`;
  const apiKey = getLocalApiKey();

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

  const response = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "beam-free", messages: [{ role: "user", content: "hi" }] }),
  });

  // The caller must NOT see the 429: another model answered.
  assert.equal(response.status, 200, "the request must be served, not failed with 429");

  const body = await response.json();
  assert.equal(body.choices?.[0]?.message?.content, "hello");
  assert.equal(body.model, order[1], "the body must name the model that actually answered");

  assert.equal(order.length, 2, "exactly one failover attempt was needed");
  assert.equal(order[0], "beam-free", "the requested model is tried first");
  assert.notEqual(order[1], "beam-free", "the replay must use a different model");

  // And the burned model is now marked, so the next request skips it entirely.
  assert.equal(upstreamHealth.cooldown("opencode", "beam-free")?.kind, "quota");
});
