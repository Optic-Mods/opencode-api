# android/ — context anchor

Short orientation file for the Android app. **Setup, permissions and architecture live in
`README.md`** (Indonesian, per project convention) — this file only records the few verified
external facts and constraints that are expensive to re-discover.

## Verified external facts (do not re-research)

| Item | Value |
|---|---|
| Embedded runtime | `nodejs-mobile/nodejs-mobile` fork, **Node 18.20.4** |
| Release tag / asset | `v18.20.4` / `nodejs-mobile-v18.20.4-android.zip` (~57 MB) |
| ABIs | `armeabi-v7a`, `arm64-v8a`, `x86_64` (no 32-bit x86) |
| TLS / undici | OpenSSL **3.0.13+quic**, undici **5.28.4** |
| Official Janea release | v0.3.3 (2021) = Node **12.19** → rejected |
| Maven artifact | **none** (Maven Central 0 hits, JitPack `Error`) → prebuilt `libnode.so` + CMake/JNI |

Node 18.20.4 covers every API `src/` uses, so `package.json`'s `engines: >=20` is advisory.
**If `src/` ever adopts a Node 20+-only API, the device build breaks first.**

`node::Start()` JNI signature and the CMake import block were taken from the official sample
(`janeasystems/nodejs-mobile-samples`, `android/native-gradle-node-folder`), not invented.

## Hard constraints

- **Node cannot restart in-process.** `POST /stop` closes the HTTP server (frees the port) but
  keeps the runtime alive; `POST /start` re-listens. Never call `process.exit()` in the bootstrap.
- **Never import `src/index.js`** in the app — it calls `main()` un-exported and exits the process.
  The bootstrap drives `startServer`/`stopServer` + `initLocalAuth`/`initCatalog` directly.
- **Java cannot set the process environment**, so config travels as `--KEY=value` argv flags,
  folded into `process.env` by `nodejs-bootstrap/main.js` before it imports `src/`.
- **`DATA_DIR` must be injected** (`files/router`) — `os.homedir()` is unreliable on Android.
- **Bind IPv4 loopback.** `HOST=localhost` can resolve to `::1` only, making the server
  unreachable from any `127.0.0.1` client. The bootstrap normalizes `localhost` → `127.0.0.1`.
- Versions live **only** in `gradle/libs.versions.toml`; never hardcode them in Gradle scripts.

## Where things are

| Path | Role |
|---|---|
| `gradle/libs.versions.toml` | single source of versions |
| `app/build.gradle.kts` | `fetchLibnode` + `syncNodeProject` tasks, NDK/CMake, jniLibs |
| `app/src/main/cpp/` | `CMakeLists.txt` + `node_jni.cpp` |
| `nodejs-bootstrap/main.js` | embedded entrypoint + loopback control API |
| `app/src/main/java/dev/opapi/router/` | `NodeRuntime`, `ProxyService`, `FloatingBubble`, `ServerStatus`, `OverlayPermission`, `MainActivity` |
| `../../.github/workflows/android.yml` | node tests + debug/release APK artifacts |

## Testing

- **Verified in the sandbox:** `CI=1 npm test`, and the bootstrap's full lifecycle under desktop
  Node (stage `main.js` + `src/` + the two `package.json` markers, then exercise
  `/state`, `/health`, `/stop`, `/start`). Confirmed: live discovery (20 models), IPv4 bind,
  `control.json` publication, and stop→start rebinding the same port.
- **Not verifiable here:** Kotlin/CMake compilation (no Android SDK; `check_preview` is
  browser-only). First CI run is the compile gate.
- **Must be tested on a real device:** the JA4/TLS cipher-order gate, FGS survival against OEM
  killers, and bubble docking vs gesture navigation.
