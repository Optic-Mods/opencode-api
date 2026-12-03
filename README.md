# OpenCode-to-API Standalone

Server API mandiri (*standalone*) yang kompatibel dengan protokol OpenAI (**OpenAI-compatible**), menyediakan akses ke model gratis dari **OpenCode Zen** dan **KiloCode Gateway**. Dirancang agar dapat berjalan langsung di **Termux Android** dan **Windows PowerShell** tanpa memerlukan CLI pihak ketiga atau dependensi eksternal yang rumit.

---

## Fitur Utama

- **Zero Dependency**: Murni dibangun dengan modul bawaan Node.js (Node 20+), tanpa instalasi paket eksternal npm yang berat.
- **TLS ClientHello JA4 Gate Bypass**: Meniru fingerprint JA4 BoringSSL/Bun (`5b57614c22b0`) dengan cipher list terurut (`OPENCODE_CIPHER_LIST` + `agent: false`) pada modul bawaan `node:https`. Mengatasi pemblokiran fake `429 FreeUsageLimitError` dari Cloudflare edge OpenCode Zen tanpa memerlukan Bun atau runtime khusus.
- **Additive Token Budgeting**: Mencegah kendala umum `finish_reason: "length"` dengan konten kosong pada model reasoning (MiMo, Crouton, Iceman, Beam, DeepSeek, dsb) saat prompt pendek, melalui kalkulasi headroom token adaptif: `max_tokens = max(requested, 1024) + 4096`.
- **Egress Forward Proxy Pool (CONNECT Tunneling)**: Mendukung perutean outbound langsung melalui proxy HTTP/HTTPS standar (Squid, CCProxy, proxy komersial) dengan rotasi pool (`round-robin`, `failover`, `random`) serta sanitasi kredensial otomatis.
- **Web GUI & Chat Playground**: Tersedia antarmuka web interaktif di `http://127.0.0.1:18080/` untuk chat testing langsung, pengaturan forward proxy & relay kustom, dan salin Local API Key.
- **CLI Self-Check Verifier**: Perangkat diagnostik mandiri via `npm run verify` dan `npm run verify:quick` untuk menguji status kesehatan, rute egress, dan throughput model secara real-time.
- **Manajemen Relay Server**: Dukungan konfigurasi relay egress (toggle on/off, tambah relay kustom dengan header `x-relay-auth`, switch relay aktif, auto failover dengan cooldown, serta deploy otomatis relay worker ke Cloudflare Workers atau Vercel Edge).
- **Deployer Otomatis Relay**:
  - **Cloudflare Workers**: Deploy otomatis modul worker dengan proteksi 32-byte auth secret (`x-relay-auth`), constant-time string comparison, payload size guard (32MB), loopback/private IP filter, dan allowlist upstream.
  - **Vercel Edge Functions**: Deploy otomatis edge function relay dengan route rewrite dan SSR isolation.
- **OpenAI-Compatible**:
  - `GET /v1/models`
  - `POST /v1/chat/completions` (mendukung streaming SSE dan non-streaming!)
  - `POST /v1/responses`
  - `GET /health` & `GET /v1/status`
- **Autentikasi Lokal**: API key default `sk-2004` (dapat dikonfigurasi lewat environment variable `LOCAL_API_KEY`). Mendukung autentikasi melalui header `Authorization: Bearer <key>`, header `x-api-key: <key>`, atau query string `?api_key=<key>`.
- **Port Auto-Bump**: Menggunakan port default `18080` dan otomatis mencoba port berikutnya (hingga `18100`) jika port sedang terpakai.
- **Katalog Live Discovery + Family Aliases**: Daftar model diambil langsung dari provider saat startup (Zen `/zen/v1/models` + `models.opencode.ai/api.json` + Kilo `/api/gateway/models`), lalu di-cache ke disk. Tidak ada lagi daftar model hardcoded sebagai sumber kebenaran, jadi katalog selalu mengikuti model yang benar-benar dilayani. Fallback: cache disk → seed kurasi (upaya terakhir). Mendukung alias shorthand family model (seperti `mimo` atau `beam`) serta context & output limit dinamis.
- **Dual Upstream Handlers**:
  - **OpenCode Zen (Gate v2)**: Penerapan client fingerprinting (v2 gate `/inference/v1`, bit-exact identifier `OPENCODE_ID_MASK`, skema tool resmi verbatim `read` + `shell`, tool aliasing `*_pi` dengan pemulihan otomatis, CLI `<env>` environment fingerprint injection pada system prompt untuk mencegah fake 429 `FreeUsageLimitError`, re-mint session ID mingguan agar session tidak kadaluarsa >30 hari, serta incremental UTF-8 decoder & SSE event framing preservation).
  - **KiloCode Gateway**: Akses keyless resmi (200 request/jam/IP).
- **Format Streaming & Non-Streaming**: Mendukung format chunk SSE `[DONE]` serta agregasi otomatis stream menjadi respon JSON standar jika klien meminta `stream: false`.
- **Triage Upstream 429/403 + Cooldown Reaktif**: Kegagalan upstream diklasifikasikan dari body, bukan diteruskan mentah-mentah.
  - `429 FreeUsageLimitError` / `Rate limit exceeded` → cooldown **per-model** (90 s, ×2 eskalasi, cap 15 menit; `Retry-After` server dihormati hingga 1 jam).
  - `403 "abusive traffic from this IP address"` → cooldown **seluruh egress upstream** (5 menit, eskalasi) dengan hint untuk memakai/mengganti relay.
  - `403 FreeTierError` varian *shape gate* → diteruskan apa adanya tanpa cooldown (penolakan deterministik; kalau ini muncul berarti gate upstream berubah).
  - Request saat cooldown **fail-fast** (`429`/`503` + header `Retry-After`) tanpa menyentuh upstream, sehingga IP tidak makin dalam kena risk control.
  - Cooldown hanya dicatat dari jawaban egress langsung; saat relay aktif, failover relay yang menangani. Respon `2xx` mereset cooldown model dan flag egress.

---

## Model yang Didukung

**Katalog Live Discovery — daftar model mengikuti provider**

Katalog bukan lagi daftar hardcoded. Saat startup server mengambil model langsung dari provider lalu menyimpannya ke disk:

1. **Live** — `GET https://opencode.ai/zen/v1/models` (model yang benar-benar dilayani detik ini) + `models.opencode.ai/api.json` (limit, biaya, status `deprecated`) + KiloCode `GET https://api.kilo.ai/api/gateway/models`.
2. **Cache** — hasil live terakhir disimpan di `~/.opencode-to-api/models-cache.json`, sehingga saat offline katalog tetap berisi definisi asli lengkap dengan limit & kapabilitas.
3. **Seed** — `src/catalog/definitions.js` kini hanya upaya terakhir (offline dan belum ada cache).

Aturan model gratis juga ditentukan provider, bukan daftar lokal:
- **OpenCode Zen**: biaya 0 (didukung bentuk `cost.input`/`cost.output` maupun `cost.text.input.price`), `status !== "deprecated"`, `tool_call !== false`, dan **ada** di daftar live `/zen/v1/models`.
- **KiloCode Gateway**: flag `isFree === true` dari gateway — sebagian model gratis tidak berakhiran `:free` (mis. `kilo-auto/free` dan `openrouter/free`) sehingga tetap terdeteksi dengan benar.

> Karena itu daftar model berubah otomatis tanpa update kode: sweep terakhir menambahkan `hy4-flash-free` dan `seaglass-alpha-free`, serta membuang `beam-free`, `crouton-alpha-free`, `inkling-2-small-free`, dan `glm-5.3-flash-free` yang sudah tidak dilayani upstream. Jalankan `GET /v1/models` untuk daftar terkini (20 model pada pengecekan terakhir: 9 OpenCode Zen + 11 KiloCode Gateway).

---

## Panduan Instalasi & Penggunaan

### 1. Di Termux Android

Pastikan Node.js sudah terpasang:
```bash
pkg update && pkg install nodejs
```

Masuk ke direktori dan jalankan server:
```bash
cd ~/opencode-to-api
npm start
```

Server akan mencetak URL dan Local API Key saat startup:
```text
┌────────────────────────────────────────────────────────┐
│             OpenCode-to-API Standalone Server          │
│       OpenAI-Compatible Local Proxy for Free Models    │
└────────────────────────────────────────────────────────┘

🚀 Server successfully running!
  • Web Dashboard  : http://127.0.0.1:18080/
  • Local Endpoint : http://127.0.0.1:18080/v1
  • Health Check   : http://127.0.0.1:18080/health
  • Local API Key  : sk-2004
  • Active Models  : 18 models available
```

Buka `http://127.0.0.1:18080/` di browser (Chrome, Firefox, dsb.) untuk mengakses:
1. **Chat Tester**: UI percakapan realtime dengan streaming SSE, visualisasi token reasoning (*thinking process*), dan pengatur parameter.
2. **Relay Server**: Tambah URL worker relay sendiri (Vercel Edge / Cloudflare), aktifkan toggle relay, atau switch relay aktif.
3. **Config & Keys**: Salin Local API Key dan contoh perintah cURL.

### 2. Di Windows PowerShell

Pastikan Node.js (v20+) sudah terinstal di Windows:
```powershell
cd opencode-to-api
npm start
```

---

## Contoh Integrasi Klien

### Menggunakan cURL

```bash
# Chat Completions (Streaming)
curl http://127.0.0.1:18080/v1/chat/completions \
  -H "Authorization: Bearer sk-2004" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "kilo-auto/free",
    "messages": [{"role": "user", "content": "Jelaskan apa itu asynchronous programming!"}],
    "stream": true
  }'

# Non-Streaming
curl http://127.0.0.1:18080/v1/chat/completions \
  -H "Authorization: Bearer sk-2004" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "beam-free",
    "messages": [{"role": "user", "content": "Halo!"}],
    "stream": false
  }'
```

### Menggunakan Python (OpenAI SDK)

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:18080/v1",
    api_key="sk-2004"  # Default; override dengan env LOCAL_API_KEY
)

response = client.chat.completions.create(
    model="kilo-auto/free",
    messages=[{"role": "user", "content": "Halo dari Python!"}]
)

print(response.choices[0].message.content)
```

---

## Verifikasi Kesiapan Server (Self-Check CLI)

Jalankan pengujian kesiapan server dan latensi model secara instan:
```bash
# Pengujian cepat (berhenti pada model pertama yang sukses menjawab)
npm run verify:quick

# Pengujian lengkap (memeriksa seluruh model aktif satu per satu)
npm run verify
```

---

## Menjalankan Pengujian (Testing)

Proyek ini dilengkapi dengan unit test menyeluruh (**52 unit tests**) dan mock upstream:
```bash
npm test
```

---

## Lisensi

Proyek ini dirilis dan dilisensikan di bawah **MIT License**. Bebas digunakan, dimodifikasi, dan didistribusikan untuk keperluan pribadi maupun pengembangan lebih lanjut.
