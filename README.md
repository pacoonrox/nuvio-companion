# Nuvio Companion

Standalone companion backend for **NuvioTVOS** (Apple TV):

- **Seerr-Style Standalone Catalog**: Completely independent of any `*arr` / Seerr stack. Includes ready-to-play **Public Domain Feature Films & Classic TV** (via Internet Archive) out of the box, plus optional standalone TMDB Trending/Popular/Search catalogs when `TMDB_API_KEY` is provided.
- **Cross-Apple-TV Watch Progress & History Sync**: SQLite-backed REST API (`/api/progress`, `/api/history`) + a `Continue Watching` Stremio/Nuvio catalog.
- **Self-Correcting Domain-Rotation Framework**: `DomainManager` probes each provider's candidate domains in the background, tracks latency & consecutive failures in SQLite, automatically fails over to the fastest healthy mirror, and supports hot-reloading or syncing a remote `providers.json` without rebuilding the tvOS app.
- **Stremio / Nuvio Addon Protocol**: Add `http://<nas-ip>:7080/manifest.json` in `NuvioTVOS -> Settings -> Addons`.

## Quick Start

```bash
npm install
npm start
```

Open `http://localhost:7080` for the web dashboard.

## Deploying to NAS (Docker)

```bash
docker compose up -d --build
```

## Sideloading NuvioTVOS via `atvloadly`

See `scripts/sideload-atv.sh` to fetch the latest unsigned `.ipa` from your GitHub Actions build (`pacoonrox/NuvioTVOS`) and stage/push it to `atvloadly` on your NAS (`http://192.168.1.237:5533`).
