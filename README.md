# nuvio-companion

Standalone catalog, SQLite watch-progress sync, and domain-rotating stream companion backend.

## Run

```bash
docker compose up -d --build
```

## Environment Variables

- `PORT` (default `7080`)
- `DATA_DIR` (default `/data`)
- `TMDB_API_KEY` or `TMDB_READ_TOKEN` (optional catalog metadata)
- `PROVIDERS_CONFIG_URL` (optional remote `providers.json` URL)
- `HEALTH_CHECK_INTERVAL_SEC` (default `300`)

## Endpoints

- `GET /manifest.json`
- `GET /catalog/:type/:id.json`
- `GET /meta/:type/:id.json`
- `GET /stream/:type/:id.json`
- `GET /api/health`
- `POST /api/playback/heartbeat`
- `GET /api/progress`
- `GET /api/calendar/upcoming`
- `GET /api/providers`
