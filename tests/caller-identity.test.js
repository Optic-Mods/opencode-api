/**
 * Caller identity for rate limiting.
 *
 * The bug this locks down: keying the limiter on the socket address meant that behind a
 * reverse proxy (Vercel, nginx, Cloudflare) every caller shared ONE budget, so the 201st
 * request of any caller answered 429 to everybody.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { clientIdentity } from "../src/router.js";
import { checkRateLimit, rateLimitKey, resetRateLimits, getRateLimitStats } from "../src/proxy/rate-limit.js";

/** Minimal stand-in for an IncomingMessage. */
function fakeReq(headers = {}, remoteAddress = "10.0.0.1") {
  return { headers, socket: { remoteAddress } };
}

test("clientIdentity prefers the real client from edge headers", () => {
  assert.equal(
    clientIdentity(fakeReq({ "x-forwarded-for": "203.0.113.7, 10.0.0.1" })),
    "203.0.113.7",
    "x-forwarded-for must yield the left-most (real client) address, not the proxy hop",
  );
  assert.equal(clientIdentity(fakeReq({ "x-real-ip": "203.0.113.8" })), "203.0.113.8");
  assert.equal(clientIdentity(fakeReq({ "cf-connecting-ip": "203.0.113.9" })), "203.0.113.9");
  assert.equal(clientIdentity(fakeReq({ "x-vercel-forwarded-for": "203.0.113.10" })), "203.0.113.10");
});

test("clientIdentity falls back to the socket when no edge header exists", () => {
  assert.equal(clientIdentity(fakeReq({}, "127.0.0.1")), "127.0.0.1");
  assert.equal(clientIdentity(fakeReq({}, "::ffff:192.168.0.5")), "192.168.0.5");
});

test("two callers behind ONE proxy address get independent budgets", () => {
  resetRateLimits();

  // Same socket address for both (that is what a proxy looks like), different clients.
  const callerA = clientIdentity(fakeReq({ "x-forwarded-for": "203.0.113.20" }, "10.0.0.1"));
  const callerB = clientIdentity(fakeReq({ "x-forwarded-for": "203.0.113.21" }, "10.0.0.1"));
  assert.notEqual(callerA, callerB);

  const a = checkRateLimit(callerA, "kilo");
  const b = checkRateLimit(callerB, "kilo");

  // Each has its own full bucket: B must NOT inherit A's usage.
  assert.equal(a.remaining, 199);
  assert.equal(b.remaining, 199);
  assert.notEqual(rateLimitKey("kilo", callerA), rateLimitKey("kilo", callerB));
});

test("opencode buckets are scoped to the UTC day, kilo to a rolling hour", () => {
  resetRateLimits();
  const now = Date.UTC(2026, 4, 17, 12, 0, 0);
  const opencodeKey = rateLimitKey("opencode", "1.2.3.4", now);
  assert.match(opencodeKey, /^opencode:\d{4}-\d{2}-\d{2}:1\.2\.3\.4$/);
  // Same caller, same day → same bucket.
  assert.equal(opencodeKey, rateLimitKey("opencode", "1.2.3.4", now + 60_000));
  // Kilo has no day component.
  assert.equal(rateLimitKey("kilo", "1.2.3.4", now), "kilo:1.2.3.4");
});

test("rate limit stats never expose caller ids", () => {
  resetRateLimits();
  checkRateLimit("secret-caller-id", "kilo");
  const stats = getRateLimitStats();
  assert.equal(stats.active, 1);
  assert.equal(stats.byUpstream.kilo, 1);
  assert.ok(!JSON.stringify(stats).includes("secret-caller-id"));
});
