/**
 * Regression test for "the server can't be stopped".
 *
 * `server.close()` only fires its callback when EVERY connection has ended, so one open SSE
 * stream kept the promise pending forever. On Android that meant POST /stop hung, the Kotlin
 * client hit its 4 s timeout, got null, and the UI painted the router as FAILED.
 *
 * stopServer must therefore always settle, and must free the port even while a client is
 * still holding a streaming connection open.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { stopServer } from "../src/server.js";

/** Starts a throwaway HTTP server whose /hang route streams and never ends. */
async function startHangingServer() {
  const server = http.createServer((req, res) => {
    if (req.url === "/hang") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: hello\n\n");
      return; // deliberately never res.end()
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

/** Opens a keep-alive request that stays open, and resolves once it is receiving data. */
function openStreamingClient(port) {
  const agent = new http.Agent({ keepAlive: true });
  const req = http.get({ port, host: "127.0.0.1", path: "/hang", agent });
  const ready = new Promise((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => res.once("data", () => resolve(res)));
  });
  return { req, agent, ready };
}

test("stopServer settles and frees the port while an SSE client is still connected", async () => {
  const { server, port } = await startHangingServer();
  const client = openStreamingClient(port);
  await client.ready;

  const startedAt = Date.now();
  await stopServer(server, { timeoutMs: 250 });
  const elapsed = Date.now() - startedAt;

  // It must not hang waiting for the stream to end, and must not resolve instantly either
  // (in-flight requests get their grace period first).
  assert.ok(elapsed >= 200, `resolved too early (${elapsed}ms): grace period was skipped`);
  assert.ok(elapsed < 5_000, `stopServer hung for ${elapsed}ms with an open stream`);

  // The listener must be gone: binding the same port again has to succeed.
  await new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", () => probe.close(resolve));
  });

  client.req.destroy();
  client.agent.destroy();
});

test("stopServer resolves immediately when idle", async () => {
  const { server } = await startHangingServer();

  const startedAt = Date.now();
  await stopServer(server, { timeoutMs: 2_000 });
  const elapsed = Date.now() - startedAt;

  // No connections at all: the graceful path wins, the force timer never fires.
  assert.ok(elapsed < 1_000, `idle stop waited for the timeout (${elapsed}ms)`);
});

test("stopServer tolerates null (already stopped)", async () => {
  await stopServer(null);
  await stopServer(undefined);
});
