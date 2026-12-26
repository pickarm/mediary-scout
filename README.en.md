# Mediary Scout v2 (巡影 v2)

Self-hosted, agent-driven multi-drive media library rewritten as a **single static Go binary + in-memory hot engine + embedded Preact SPA** (~35.5 MB Docker image, zero Node.js runtime).

## Key Highlights

- **Orders-of-Magnitude Speedup (10,000-work local benchmark)**
  - Library poster wall pagination: `17,651 ms` (v1) → **`1.65 µs`** RCU pre-compressed gzip (`>10,000,000x`) / **`0.96 ms`** uncached in-memory sort (`>18,000x`).
  - Active tasks lookup (10,000 history rows): `42.33 ms` → **`0.51 µs`** (`>82,000x`).
  - Chinese trigram search: `16.03 ms` → **`0.19 µs`** index / **`7.39 µs`** paginated.
  - Zero-alloc single-pass media filename lexer: **`1.18 µs`**.
  - Directory fingerprint O(1) short-circuit: **`16 ns`**.
- **Zero-Change Docker Upgrade & One-Click Migration**
  - Fully compatible with existing `docker-compose.fork.yml` and all 50 environment variables.
  - Includes a `/usr/local/bin/node` multicall shim inside the container so legacy healthcheck and `reset-password.mjs` commands continue to work without Node.js.
  - Keeps all 59 legacy `public.*` tables strictly read-only while migrating into the isolated `xunying_v2` 9-table schema after verifying the owner's original `scrypt` password.
- **100% Feature Parity**
  - 6 drives (`pan115`, `quark`, `uc`, `guangya` with 3-layer coordination, `tianyi`, `pan123`).
  - 15+ resource & community providers (TMDB + built-in image proxy, PanSou, Prowlarr, HaiSou, Jev, Assrt, Nullbr, Xiaoya PG, Online Docs, AnimeGarden/Mikan, HDHive 3-mode OAuth, JuYing, Wave-6 Cloud Solver + Dian115/HDHaven/Pianku/SeedHub/Woniu).
  - Full library scanner/organizer/drift index, STRM virtual tree/OpenList/3-layer delete safety/TMM scraper, 115 life stream (5 risk redlines), Emby/Jellyfin real inventory audit, Check-in center (115 zero outbound), Douban sync, 26-tool AI assistant with permanent soft archive, Weixin/Feishu/Telegram bots, GHCR update checker, and redacted live JSONL logs.

See [docs/README.md](./docs/README.md) and [README.md](./README.md) (Simplified Chinese) for full documentation.
