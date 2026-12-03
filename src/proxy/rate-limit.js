/**
 * Local flood protection: our own numbers, per caller and per upstream.
 *
 * The key is the CALLER identity, not the socket address. Every request behind a reverse
 * proxy (Vercel, nginx, Cloudflare…) shares one socket address, so keying on it gave the
 * whole world a single 200/day budget — the 201st request of ANY caller answered 429 to
 * everybody. `src/router.js` resolves the caller (see `clientIdentity()`) and passes it here.
 *
 * This is not upstream quota accounting: what the upstream meters is tracked per model in
 * `src/proxy/upstream-health.js` and per relay egress in `src/proxy/cooldown.js`.
 */

const rateLimitMap = new Map();

export const RATE_LIMIT_MAX = {
  opencode: 200, // 200 requests per UTC day, per caller
  kilo: 200, // 200 requests per rolling hour, per caller
};

/** Hard ceiling on tracked keys — the map must not grow without bound. */
const MAX_TRACKED_KEYS = 5_000;
const PRUNE_INTERVAL_MS = 30_000;

let lastPruneAt = 0;

function rateLimitResetAt(upstream, now) {
  if (upstream === "kilo") return now + 60 * 60_000;
  const nextUtcDay = new Date(now);
  nextUtcDay.setUTCHours(24, 0, 0, 0);
  return nextUtcDay.getTime();
}

// The UTC day only changes once a day, so build the prefix at most once a minute instead of
// allocating a Date on every request.
let dayKey = { computedAt: 0, value: "" };

function utcDayKey(now) {
  if (now - dayKey.computedAt < 60_000 && dayKey.value) return dayKey.value;
  dayKey = { computedAt: now, value: new Date(now).toISOString().slice(0, 10) };
  return dayKey.value;
}

export function rateLimitKey(upstream, callerId, now = Date.now()) {
  if (upstream === "kilo") return `${upstream}:${callerId}`;
  return `${upstream}:${utcDayKey(now)}:${callerId}`;
}

function pruneExpiredKeys(now) {
  for (const [key, entry] of rateLimitMap.entries()) {
    if (entry.resetAt <= now) rateLimitMap.delete(key);
  }
  lastPruneAt = now;
}

/**
 * Amortised pruning: the sweep is O(n), so it runs at most every `PRUNE_INTERVAL_MS` (or
 * immediately once the map hits its ceiling) rather than on every request, which under a
 * burst was the thing keeping the loop busy.
 */
function maybePrune(now) {
  if (rateLimitMap.size === 0) return;
  if (rateLimitMap.size > MAX_TRACKED_KEYS || now - lastPruneAt > PRUNE_INTERVAL_MS) {
    pruneExpiredKeys(now);
  }
}

/**
 * @param {string} callerId stable per-caller identity (never a shared proxy IP alone)
 * @param {string} upstream "opencode" | "kilo"
 * @returns {{ allowed: boolean, remaining: number, resetAt: number, limit: number, key: string }}
 */
export function checkRateLimit(callerId, upstream) {
  const max = RATE_LIMIT_MAX[upstream] || 200;
  const now = Date.now();
  const key = rateLimitKey(upstream, callerId, now);

  maybePrune(now);

  const entry = rateLimitMap.get(key);

  if (!entry || entry.resetAt <= now) {
    const resetAt = rateLimitResetAt(upstream, now);
    rateLimitMap.set(key, { count: 1, resetAt });
    return { allowed: true, remaining: max - 1, resetAt, limit: max, key };
  }

  if (entry.count >= max) {
    return { allowed: false, remaining: 0, resetAt: entry.resetAt, limit: max, key };
  }

  entry.count++;
  return { allowed: true, remaining: max - entry.count, resetAt: entry.resetAt, limit: max, key };
}

/** Bucket count for /health and the dashboard (no caller ids exposed). */
export function getRateLimitStats(now = Date.now()) {
  const byUpstream = {};
  let active = 0;
  for (const [key, entry] of rateLimitMap.entries()) {
    if (entry.resetAt <= now) continue;
    active++;
    const upstream = key.split(":")[0];
    byUpstream[upstream] = (byUpstream[upstream] || 0) + 1;
  }
  return { tracked: rateLimitMap.size, active, byUpstream };
}

/** Test helper. */
export function resetRateLimits() {
  rateLimitMap.clear();
  lastPruneAt = 0;
  dayKey = { computedAt: 0, value: "" };
}
