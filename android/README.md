# opapi Router — aplikasi Android

Aplikasi Android native (Kotlin) yang menjalankan **implementasi Node.js di repo ini apa adanya**
sebagai router OpenAI-compatible on-device, plus **floating bubble dengan edge docking**.
Server dan bubble sama-sama di-host di **satu foreground service**, sehingga router tetap
melayani saat aplikasi di-background dan jauh lebih tahan terhadap low-memory killer.

Kode proxy (`src/`) **tidak ditulis ulang dan tidak difork** — folder itu disalin ke dalam APK
saat build (lihat `syncNodeProject` di `app/build.gradle.kts`).

## Fakta runtime yang sudah diverifikasi

| Item | Nilai |
|---|---|
| Runtime yang di-embed | `nodejs-mobile/nodejs-mobile`, **Node 18.20.4** |
| Release / aset | tag `v18.20.4`, aset `nodejs-mobile-v18.20.4-android.zip` (~57 MB) |
| ABI | `armeabi-v7a`, `arm64-v8a`, `x86_64` (tidak ada x86 32-bit) |
| TLS / undici | OpenSSL **3.0.13+quic**, undici **5.28.4** |
| Artefak Maven | **tidak ada** (Maven Central 0 hasil, JitPack `Error`) → wajib pakai `libnode.so` prebuilt + CMake/JNI |

Release resmi Janea (v0.3.3, 2021) hanya Node 12.19 dan **tidak dipakai**: `src/` membutuhkan
`fetch` global dan `AbortSignal.timeout`. Node 18.20.4 sudah mencukupi semua API yang dipakai,
jadi `engines: >=20` di `package.json` bersifat anjuran. **Catatan:** kalau nanti `src/` memakai
API khusus Node 20+, build device akan rusak lebih dulu.

## Struktur

```
android/
├─ gradle/libs.versions.toml        # SATU-SATUNYA sumber versi (AGP, Kotlin, SDK, libnode, deps)
├─ settings.gradle.kts / build.gradle.kts / gradle.properties
├─ nodejs-bootstrap/main.js         # bootstrap embedded + control API loopback
└─ app/
   ├─ build.gradle.kts              # task fetchLibnode + syncNodeProject, NDK/CMake, jniLibs
   └─ src/main/
      ├─ cpp/                        # CMakeLists.txt + node_jni.cpp (node::Start)
      ├─ java/dev/opapi/router/
      │  ├─ NodeRuntime.kt           # start Node sekali, ekstrak aset, kirim config via argv
      │  ├─ ProxyService.kt          # foreground service (specialUse): Node + bubble + polling
      │  ├─ FloatingBubble.kt        # overlay, drag, snap ke tepi, dock
      │  ├─ ServerStatus.kt          # ServerSnapshot + client control API
      │  ├─ OverlayPermission.kt     # overlay / notifikasi / battery optimisation
      │  └─ MainActivity.kt          # halaman status + checklist izin
      └─ res/                        # layout, strings, colors, themes, ikon adaptif
```

## Build (GitHub Actions, karena tidak ada Android SDK di sandbox)

Dua workflow, dipisah dengan sengaja:

**`.github/workflows/android.yml`** — otomatis saat push/PR. Dua job berjalan **paralel**
(tidak ada `needs`, jadi kegagalan lint tidak menahan APK):

1. `checks` → `CI=1 npm test` lalu `gradle lintDebug -Popapi.lintStrict=true`
   (laporan lint diunggah sebagai artefak `lint-report`).
2. `apk` → `gradle assembleDebug` saja, tanpa lint. Artefak: `opapi-router-debug`.

**`.github/workflows/release.yml`** — **manual saja** (`workflow_dispatch`, tidak pernah
jalan saat push) dan **tanpa input**: nomor versi dibaca langsung dari
`android/gradle/libs.versions.toml`. Tanpa langkah lint; `checkReleaseBuilds` juga dimatikan
di Gradle. Workflow ini **hanya menghasilkan artefak** — tidak membuat GitHub Release, tidak
membuat tag, dan tidak butuh izin `contents: write`.
Artefak: `opapi-router-release-<versi>`.

```bash
gh workflow run release
gh run download -R Optic-Mods/opencode-api -n opapi-router-release-1.0.0-arm64-v8a
```

Setiap ABI diunggah sebagai **artefak terpisah** (`...-armeabi-v7a`, `...-arm64-v8a`,
`...-x86_64`), jadi sekali unduh hanya berisi satu APK — bukan satu zip besar berisi semua
ABI. Artefak GitHub memang selalu berupa zip; itu batasan platform, bukan pilihan.

### Versi aplikasi

Satu-satunya tempat menaikkan versi adalah `android/gradle/libs.versions.toml`:

```toml
appVersionName = "1.0.0"
appVersionCode = "1"   # naikkan setiap rilis, tidak boleh sama/turun
```

`app/build.gradle.kts` membacanya lewat `libs.versions.*`, jadi build lokal dan CI selalu
memakai versi yang sama tanpa flag tambahan.

## Split APK per ABI

Setiap build type menghasilkan **satu APK per ABI** (`armeabi-v7a`, `arm64-v8a`, `x86_64`),
karena masing-masing membawa `libnode.so` sendiri (~19 MB). APK universal akan berukuran
~200 MB — terlalu besar hanya untuk mengetes build debug. Pasang split yang cocok dengan
perangkat; `arm64-v8a` sudah mencakup hampir semua HP.

- Output: `app/build/outputs/apk/<varian>/app-<abi>-<varian>.apk`
- Build satu ABI saja (lebih cepat): `gradle assembleDebug -Popapi.abis=arm64-v8a`
- Butuh satu APK untuk semua perangkat? set `isUniversalApk = true` sementara di
  `android/app/build.gradle.kts` (ukuran kembali ~200 MB).

## Signing (debug + release)

Kedua varian — `debug` dan `release` — ditandatangani dengan **keystore yang sama**, sehingga
APK debug bisa meng-upgrade instalasi release di perangkat (tidak kena
`INSTALL_FAILED_UPDATE_INCOMPATIBLE`).

Keystore **tidak pernah di-commit**, karena repo ini publik: siapa pun yang memegangnya bisa
menerbitkan APK yang dianggap Android sebagai update resmi aplikasi ini. Urutan pencarian
kredensial (yang pertama ditemukan dipakai):

1. `signing.properties` + file `.jks` di root repo — untuk build lokal.
2. Variabel environment `KEYSTORE_PATH`, `KEYSTORE_STORE_PASSWORD`, `KEYSTORE_KEY_PASSWORD`,
   `KEYSTORE_KEY_ALIAS` — dipakai CI.
3. Tidak ada keduanya → fallback ke signing bawaan AGP, jadi clone tanpa key tetap bisa build.

Contoh `signing.properties` (root repo, sudah masuk `.gitignore`):

```properties
storeFile=keystore_2762f879.jks
storePassword=...
keyAlias=alias_2bf88dc3
keyPassword=...
```

Di CI, workflow menuliskan `signing.properties` dari repo secrets `KEYSTORE_BASE64`
(isinya `base64 -w0 keystore_2762f879.jks`), `KEYSTORE_STORE_PASSWORD`, `KEYSTORE_KEY_PASSWORD`,
dan `KEYSTORE_KEY_ALIAS`. Kalau secret belum diisi, build tetap jalan dengan peringatan.
Job `apk` juga menjalankan `apksigner verify --print-certs` untuk membuktikan kedua APK
membawa sertifikat yang sama.

### Build lokal

```bash
cd android
sdkmanager "ndk;27.0.12077973" "cmake;3.22.1" "platforms;android-35" "build-tools;35.0.0"
gradle assembleDebug          # APK per ABI: app/build/outputs/apk/debug/
```

Membatasi ABI (mempercepat build): `gradle assembleDebug -Popapi.abis=arm64-v8a`.

## Cara kerja saat runtime

```
MainActivity → ProxyService (foreground, specialUse)
                 ├─ NodeRuntime.start() → node::Start() → main.js
                 │     ├─ 127.0.0.1:18080   API OpenAI-compatible
                 │     └─ 127.0.0.1:<port>  control API: /state /start /stop
                 ├─ FloatingBubble (TYPE_APPLICATION_OVERLAY)
                 └─ polling /state tiap 3 detik → warna bubble + notifikasi
```

- Konfigurasi dikirim sebagai argv (`--DATA_DIR=… --PORT=… --CONTROL_TOKEN=…`) karena Java tidak
  bisa mengubah environment process. `main.js` memasukkan flag tersebut ke `process.env`
  sebelum meng-import `src/`.
- `DATA_DIR` **wajib** di-inject (`files/router`): `os.homedir()` tidak andal di Android.
- Port control bisa bergeser kalau 18081 dipakai aplikasi lain, jadi bootstrap menulis
  `control.json` (`{port, token}`) yang dibaca `NodeRuntime.awaitControlEndpoint()`.
- **Node tidak bisa di-restart in-process.** Karena itu "stop" hanya menutup HTTP server
  (port dilepas) sementara runtime tetap hidup; `POST /start` akan listen lagi.
- Control API hanya listen di loopback dan memakai token (`x-control-token`), karena semua
  aplikasi di device bisa menghubungi 127.0.0.1.
- Bubble: tap → buka dashboard, long-press → start/stop server. Warna = state
  (hijau jalan, kuning start, abu-abu stop, merah gagal). Posisi & sisi dock disimpan di
  SharedPreferences.

## Izin yang perlu diberikan manual

1. **Display over other apps** — untuk bubble (`Settings.ACTION_MANAGE_OVERLAY_PERMISSION`).
2. **Notifications** (Android 13+) — agar notifikasi foreground service tampil.
3. **Battery optimisation exemption** — supaya OEM killer tidak mematikan service.

## Verifikasi di device

```bash
adb install -r app-debug.apk
adb logcat -s opapi-node            # log Node (stdout/stderr dialihkan ke logcat)
adb shell run-as dev.opapi.router cat files/router/opapi-boot.log
curl http://127.0.0.1:18080/v1/models -H "Authorization: Bearer sk-2004"
```

Yang **wajib** dites di device (tidak bisa diverifikasi di sandbox):

- **Gate JA4/TLS**: proxy bergantung pada urutan cipher TLS tertentu. Node 18.20.4 memakai
  OpenSSL 3.0.13 (jalur kode TLS yang sama seperti desktop), tapi harus dipastikan di device
  sebelum dipakai serius.
- **Ketahanan foreground service** terhadap ROM agresif (Samsung/Xiaomi/Oppo dan sejenisnya).
- **Bubble docking** terhadap gesture navigation / sudut layar.

## Mengganti versi libnode

Semua versi ada di `gradle/libs.versions.toml`:

```toml
nodejsMobile = "18.20.4"
nodejsMobileReleaseTag = "v18.20.4"
nodejsMobileAbis = "armeabi-v7a,arm64-v8a,x86_64"
```

Naikkan ketiganya sekaligus bila upstream merilis versi baru (aset harus tetap bernama
`nodejs-mobile-<tag>-android.zip`). Setelah ganti versi, hapus `app/build/libnode*` agar
`fetchLibnode` mengunduh ulang.
