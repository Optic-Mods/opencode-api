# opencode-to-api — project notes

## Source
- Cloned from https://github.com/zuher5/opencode-to-api (commit fab53fa, package v1.6.0). MIT.

## Run
- Zero npm dependencies: plain Node builtins, requires Node >= 20. Do NOT run `npm install` (nothing to install).
- Start: `npm start` → Node HTTP server on `127.0.0.1:18080` (auto-bumps up to 18100 if the port is busy).
- Web GUI / chat playground: http://127.0.0.1:18080/ (served from `src/web/`).
- Local API key default `sk-2004`, override with env `LOCAL_API_KEY`. All env options are listed in `.env.example`.

## Test
- `CI=1 npm test` → 63 tests via node:test, ~9s. Fully offline (mock upstream + fixtures in `tests/fixtures/`).
- `npm run verify:quick` / `npm run verify` DO need real outbound access to OpenCode Zen / KiloCode Gateway.

## Upstream egress (checked in this sandbox)
- Requests DO reach upstream: every model answers in ~0.8-2.5s with a real completion or a structured upstream error, so connectivity is fine.
- OpenCode Zen ids from this IP: mostly `FreeUsageLimitError` (429, per-IP free quota) — `beam-free` is `RegionError`. -> use the KiloCode Gateway ids or deploy a relay/`UPSTREAM_PROXY_URL`.
- KiloCode ids that actually returned completions: `kilo-auto/free`, `openrouter/free`, `nvidia/nemotron-3-ultra-550b-a55b:free`, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free`, `nvidia/nemotron-3.5-super-vl:free`.
- The old bundled catalog was stale (`cohere/north-mini-code:free`, `dots-studio/dots-3-note-preview:free` gone upstream); that is now handled automatically by live discovery — check `GET /v1/models` for the truth.

## Catalog
- Live-discovered at startup, then disk-cached: Zen `/zen/v1/models` + `models.opencode.ai/api.json` + Kilo `/api/gateway/models`. Fallback chain is live → disk cache → curated seed (`src/catalog/definitions.js`), so the seed is ONLY a last resort (first run offline) and is no longer the source of truth.
- Free-ness comes from the providers: Zen = zero cost (flat or nested cost shape) + `status !== "deprecated"` + `tool_call !== false` + present in the live `/zen/v1/models` list; Kilo = `isFree === true` (NOT the `:free` suffix — `kilo-auto/free` and `openrouter/free` are free without it).
- `buildLiveCatalog()` / `resolveCatalog()` are pure (they take parsed payloads), so discovery is testable offline; fixtures copied from real payloads live in `tests/fixtures/`.
- Adding/removing a model needs no code change. The cache file is `~/.opencode-to-api/models-cache.json`; a cache in the legacy id-array format is ignored on purpose.

## Android app (android/)
- Native Kotlin app that embeds this repo's `src/` **verbatim** (copied into APK assets by `syncNodeProject` at build time) — it is NOT a proxy rewrite. CI builds it (`.github/workflows/android.yml`); there is no Android SDK in this sandbox, so Kotlin/CMake compile errors only surface in GitHub Actions.
- Embedded runtime is nodejs-mobile **Node 18.20.4** (no Maven artifact exists — fetched as a release zip, wired via CMake/JNI `node::Start`). Node 18.20.4 covers every API `src/` uses, so `engines: >=20` is advisory, BUT a Node 20+-only API added to `src/` would break the device build first.
- Node cannot restart in-process: `POST /stop` on the loopback control API closes the HTTP server but keeps the runtime alive. Never import `src/index.js` from the app — its `main()` ends in `process.exit`.
- Java cannot set the process environment, so config reaches Node as `--KEY=value` argv flags. Bind `127.0.0.1` explicitly: `HOST=localhost` can resolve to `::1` only and makes the server unreachable from IPv4 clients.
- Versions live only in `android/gradle/libs.versions.toml`. Details: `android/README.md` (Indonesian, per convention) + `android/CATALOG.md`.
- App version = `appVersionName`/`appVersionCode` in that same catalog. Bump them THERE; `release.yml` has no inputs and reads the catalog, so never reintroduce `-P` version flags or workflow inputs.
- CI layout: `android.yml` (push/PR) runs TWO parallel jobs, no `needs` — `checks` (npm test + `lintDebug -Popapi.lintStrict=true`) and `apk` (debug, no lint). `release.yml` is MANUAL only (`workflow_dispatch`) and release-only, no lint. Shared setup is the composite action `.github/actions/android-env`.
- ABI splits are ON for EVERY build type: each APK carries its own ~19 MB `libnode.so`, so a universal APK would be ~200 MB. Output is `app-<abi>-<variant>.apk`; `-Popapi.abis=arm64-v8a` builds just one.
- Signing: one uploaded keystore signs BOTH debug and release (`signingConfigs.opapi`), so debug APKs upgrade release installs. The `.jks` + `signing.properties` are gitignored because the repo is PUBLIC — never commit signing material. CI rebuilds them from `KEYSTORE_*` repo secrets and checks with `apksigner`.
- **Kotlin owns the run state**, not the server: `AppPrefs.desiredRunning` is the single source of truth, Node is started with `--AUTOSTART=0`, and the listener is only started via `POST /start`. Never reintroduce unconditional `ProxyService.start()` from `onCreate` or `AUTOSTART=1` — that was the "server starts by itself" bug.
- Control API (loopback, `android/nodejs-bootstrap/main.js`): `GET /state`, `POST /start|/stop|/restart|/reasoning`. `POST /restart` rebuilds the listener; the Node runtime itself is never restarted (impossible in-process).
- `stopServer()` in `src/server.js` MUST keep its bounded wait (`closeAllConnections()` after a grace period). Plain `server.close()` never resolves while an SSE stream is open, which made Stop hang and the UI report FAILED. Regression test: `tests/stop-server.test.js`.
- On device the app passes `--SERVE_WEB=0` and renders a native Kotlin dashboard; `src/web/` is kept for the Vercel deployment, so keep `tests/web-gui.test.js` green (default is `serveWeb: true`).
- Reasoning: the dashboard sets a server-side default (`POST /reasoning` → `config.defaultReasoningEffort`), injected as `reasoning_effort` only when the request sets none, so per-request client control always wins.
- The bubble is retried on every permission change (`ACTION_REFRESH_BUBBLE`); overlay permission can only be granted from system settings, so a one-shot `showBubble()` can never work. `RouterWatchdog` (JobScheduler) is what survives OEM kills — it is cancelled on Stop so a stopped router never resurrects.

## Publishing
- Public repo: https://github.com/Optic-Mods/opencode-api (`origin`). The original upstream `zuher5/opencode-to-api` is kept as the `upstream` remote — do not push there.
- CI artifacts only: `android` (push/PR) uploads `opapi-router-debug-<abi>`; the manual `release` workflow uploads `opapi-router-release-<version>-<abi>`. One artifact PER ABI (each download = one APK), never a single combined zip. Neither creates a GitHub Release or tag — that is deliberate, keep it that way. Download with `gh run download -R Optic-Mods/opencode-api -n <artifact>`. Artifact names must track `nodejsMobileAbis` in the catalog.
- Two CI-only pitfalls already fixed, do not regress: `node --test` needs a shell-expanded glob (`tests/*.test.js`, not `tests/**/*.test.js`); and build-tools ships `apksigner` + `apksigner.bat`, so match the exact name when verifying.

## Conventions & pitfalls
- README (and its docs) are written in Indonesian — keep that language when editing docs.
- Tests start servers on ephemeral ports; never hardcode 18080 in new tests.
- Upstream HTTP calls go through `src/proxy/` + `src/adapters/`; a second copy of TLS/proxy logic would break the JA4 fingerprint bypass.
