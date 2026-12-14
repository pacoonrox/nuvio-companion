import express from "express";
import cors from "cors";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CompanionDB } from "./db.js";
import { DomainManager } from "./domainManager.js";
import {
  TmdbCatalogProvider,
  CATALOG_STUDIOS,
  CATALOG_NETWORKS,
  MOVIE_GENRES,
  TV_GENRES,
} from "./providers/tmdbCatalog.js";
import { CinebyProvider } from "./providers/cinebyProvider.js";
import { handleHlsProxyRequest } from "./hlsProxy.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const PORT = Number(process.env.PORT || 7080);
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT_DIR, "data");
const DB_PATH = path.join(DATA_DIR, "companion.db");
const PROVIDERS_PATH = process.env.PROVIDERS_CONFIG_PATH || path.join(ROOT_DIR, "providers.json");
const REMOTE_CONFIG_URL = process.env.PROVIDERS_CONFIG_URL || "";
const HEALTH_CHECK_INTERVAL_SEC = Number(process.env.HEALTH_CHECK_INTERVAL_SEC || 300);

const db = new CompanionDB(DB_PATH);
const domainManager = new DomainManager({
  configPath: PROVIDERS_PATH,
  defaultConfigPath: path.join(ROOT_DIR, "providers.json"),
  db,
  remoteConfigUrl: REMOTE_CONFIG_URL,
});
domainManager.startBackgroundChecks(HEALTH_CHECK_INTERVAL_SEC);

const tmdbProvider = new TmdbCatalogProvider({
  apiKey: process.env.TMDB_API_KEY || "",
  readToken: process.env.TMDB_READ_TOKEN || "",
});

const cinebyProvider = new CinebyProvider({
  id: "cineby",
  domainManager,
  db,
  tmdbProvider,
});

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(ROOT_DIR, "public")));

// Helper to parse Stremio extra path segment like "search=matrix&skip=20"
function parseExtra(extraParam = "") {
  const result = {};
  if (!extraParam) return result;
  for (const part of extraParam.split("&")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = decodeURIComponent(part.slice(0, idx));
    const val = decodeURIComponent(part.slice(idx + 1));
    result[key] = val;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Stremio / Nuvio Addon Protocol Endpoints
// ---------------------------------------------------------------------------

app.get("/manifest.json", (_req, res) => {
  const catalogs = [
    {
      type: "movie",
      id: "continue_watching",
      name: "Continue Watching",
    },
    {
      type: "series",
      id: "next_up",
      name: "Next Up",
    },
  ];

  if (tmdbProvider.enabled) {
    catalogs.push(
      {
        type: "movie",
        id: "tmdb_popular_movies",
        name: "Popular Movies",
        extra: [
          { name: "search", isRequired: false },
          { name: "genre", isRequired: false, options: Object.keys(MOVIE_GENRES) },
          { name: "skip", isRequired: false },
        ],
      },
      {
        type: "series",
        id: "tmdb_popular_series",
        name: "Popular Series",
        extra: [
          { name: "search", isRequired: false },
          { name: "genre", isRequired: false, options: Object.keys(TV_GENRES) },
          { name: "skip", isRequired: false },
        ],
      },
      {
        type: "movie",
        id: "tmdb_upcoming_movies",
        name: "Upcoming Movies",
        extra: [{ name: "skip", isRequired: false }],
      },
      {
        type: "series",
        id: "tmdb_upcoming_series",
        name: "Upcoming Series",
        extra: [{ name: "skip", isRequired: false }],
      },
      {
        type: "series",
        id: "network_apple_tv",
        name: "Apple TV+",
        extra: [{ name: "skip", isRequired: false }],
      },
      {
        type: "series",
        id: "network_netflix",
        name: "Netflix",
        extra: [{ name: "skip", isRequired: false }],
      },
      {
        type: "series",
        id: "network_hbo",
        name: "HBO",
        extra: [{ name: "skip", isRequired: false }],
      },
      {
        type: "series",
        id: "network_paramount",
        name: "Paramount+",
        extra: [{ name: "skip", isRequired: false }],
      },
      {
        type: "series",
        id: "network_disney",
        name: "Disney+",
        extra: [{ name: "skip", isRequired: false }],
      },
      {
        type: "movie",
        id: "tmdb_studios",
        name: "Studios",
        extra: [
          { name: "genre", isRequired: false, options: Object.keys(CATALOG_STUDIOS) },
          { name: "skip", isRequired: false },
        ],
      },
      {
        type: "series",
        id: "tmdb_networks",
        name: "Networks",
        extra: [
          { name: "genre", isRequired: false, options: Object.keys(CATALOG_NETWORKS) },
          { name: "skip", isRequired: false },
        ],
      }
    );
  }

  res.json({
    id: "io.pacoonrox.nuvio.companion",
    version: "0.1.0",
    name: "Cineby",
    description:
      "Cineby standalone catalog, cross-Apple-TV resume sync, and rotating stream engine.",
    resources: ["catalog", "meta", "stream"],
    types: ["movie", "series"],
    idPrefixes: ["tmdb:", "tt"],
    catalogs,
    behaviorHints: {
      configurable: false,
      configurationRequired: false,
    },
  });
});

async function handleCatalog(req, res) {
  try {
    const { type, id } = req.params;
    const extra = parseExtra(req.params.extra || "");
    const search = extra.search || req.query.search || "";
    const genre = extra.genre || req.query.genre || "";
    const skip = Number(extra.skip || req.query.skip || 0);

    if (id === "continue_watching" || id === "next_up") {
      const allItems = db.listProgress({ includeCompleted: false, limit: 60 });
      const items = id === "next_up"
        ? allItems.filter((r) => (r.season > 0 || r.episode > 0) && r.position_sec <= 5)
        : allItems.filter((r) => r.position_sec > 5 || (r.season === 0 && r.episode === 0));
      const metas = items.map((row) => {
        const epTag = row.season > 0 || row.episode > 0
          ? `S${String(row.season).padStart(2, "0")}E${String(row.episode).padStart(2, "0")}`
          : "";
        const timeStr = row.position_sec > 0
          ? row.duration_sec > 0
            ? `Resume at ${Math.floor(row.position_sec / 60)}m / ${Math.floor(row.duration_sec / 60)}m`
            : `Resume at ${Math.floor(row.position_sec / 60)}m`
          : epTag
            ? `Next Up: ${epTag}`
            : "Continue Watching";
        return {
          id: row.content_id,
          type: row.content_type || (epTag ? "series" : "movie"),
          name: epTag ? `${row.title || row.content_id} · ${epTag}` : (row.title || row.content_id),
          poster: row.poster || undefined,
          description: [epTag && row.episode_title ? `${epTag}: ${row.episode_title}` : epTag, timeStr]
            .filter(Boolean)
            .join(" — "),
        };
      });
      return res.json({ metas });
    }

    const NETWORK_CATALOG_MAP = {
      network_apple_tv: CATALOG_NETWORKS["Apple TV+"],
      network_netflix: CATALOG_NETWORKS.Netflix,
      network_hbo: CATALOG_NETWORKS.HBO,
      network_paramount: CATALOG_NETWORKS["Paramount+"],
      network_disney: CATALOG_NETWORKS["Disney+"],
    };

    if (NETWORK_CATALOG_MAP[id]) {
      const metas = await tmdbProvider.getCatalog({
        type: "series",
        networkId: NETWORK_CATALOG_MAP[id],
        skip,
      });
      return res.json({ metas });
    }

    if (id === "tmdb_popular_movies" || id === "tmdb_trending_movies") {
      const metas = await tmdbProvider.getCatalog({ type: "movie", category: "popular", search, genre, skip });
      return res.json({ metas });
    }
    if (id === "tmdb_popular_series" || id === "tmdb_trending_series") {
      const metas = await tmdbProvider.getCatalog({ type: "series", category: "popular", search, genre, skip });
      return res.json({ metas });
    }
    if (id === "tmdb_upcoming_movies") {
      const metas = await tmdbProvider.getCatalog({ type: "movie", category: "upcoming", skip });
      return res.json({ metas });
    }
    if (id === "tmdb_upcoming_series") {
      const metas = await tmdbProvider.getCatalog({ type: "series", category: "upcoming", skip });
      return res.json({ metas });
    }
    if (id === "tmdb_studios") {
      const metas = await tmdbProvider.getCatalog({
        type: "movie",
        category: "studio",
        genre: genre || "A24",
        skip,
      });
      return res.json({ metas });
    }
    if (id === "tmdb_networks") {
      const metas = await tmdbProvider.getCatalog({
        type: "series",
        category: "network",
        genre: genre || "Apple TV+",
        skip,
      });
      return res.json({ metas });
    }

    res.json({ metas: [] });
  } catch (err) {
    console.error("[catalog] error:", err);
    res.status(500).json({ metas: [], error: err.message });
  }
}

app.get("/catalog/:type/:id.json", handleCatalog);
app.get("/catalog/:type/:id/:extra.json", handleCatalog);

app.get("/meta/:type/:id.json", async (req, res) => {
  try {
    const { type } = req.params;
    const id = decodeURIComponent(req.params.id);
    let meta = null;

    if (id.startsWith("tmdb:")) {
      meta = await tmdbProvider.getMeta(id, type);
    }

    if (!meta) return res.status(404).json({ meta: null });

    const progress = db.getProgress(id);
    if (progress) {
      meta.companionProgress = {
        positionSec: progress.position_sec,
        durationSec: progress.duration_sec,
        completed: Boolean(progress.completed),
        updatedAt: progress.updated_at,
        deviceName: progress.device_name,
      };
    }

    res.json({ meta });
  } catch (err) {
    console.error("[meta] error:", err);
    res.status(500).json({ meta: null, error: err.message });
  }
});

app.get("/stream/:type/:id.json", async (req, res) => {
  try {
    const { type } = req.params;
    const id = decodeURIComponent(req.params.id);
    const hostHeader = req.get("host") || `localhost:${PORT}`;
    const proxyBaseUrl = `${req.protocol}://${hostHeader}/proxy/hls`;
    const streams = await cinebyProvider.getStreams(type, id, { proxyBaseUrl });
    res.json({ streams });
  } catch (err) {
    console.error("[stream] error:", err);
    res.status(500).json({ streams: [], error: err.message });
  }
});

app.get("/proxy/hls", handleHlsProxyRequest);

app.post("/api/streams/report-failure", (req, res) => {
  const url = String(req.body?.url || "");
  if (!url) return res.status(400).json({ error: "url is required" });
  cinebyProvider.reportStreamFailure(url);
  res.json({ recorded: true });
});

// ---------------------------------------------------------------------------
// Watch Progress & History Sync API (Cross-Apple-TV)
// ---------------------------------------------------------------------------

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "nuvio-companion",
    version: "0.1.0",
    tmdbEnabled: tmdbProvider.enabled,
    uptimeSec: Math.floor(process.uptime()),
  });
});

app.get("/api/progress", (req, res) => {
  const profileId = String(req.query.profileId || "default");
  const includeCompleted = req.query.includeCompleted === "true";
  const limit = Math.min(200, Number(req.query.limit || 50));
  const items = db.listProgress({ profileId, includeCompleted, limit });
  res.json({ profileId, items });
});

app.get("/api/progress/:contentId", (req, res) => {
  const contentId = decodeURIComponent(req.params.contentId);
  const profileId = String(req.query.profileId || "default");
  const season = Number(req.query.season || 0);
  const episode = Number(req.query.episode || 0);
  const item = db.getProgress(contentId, { profileId, season, episode });
  if (!item) return res.status(404).json({ error: "Not found" });
  res.json(item);
});

app.post("/api/playback/heartbeat", (req, res) => {
  const body = req.body || {};
  if (!body.contentId) {
    return res.status(400).json({ error: "contentId is required" });
  }
  const result = db.recordHeartbeat({
    sessionId: body.sessionId,
    profileId: body.profileId || "default",
    contentId: String(body.contentId),
    contentType: body.contentType || "movie",
    title: body.title || "",
    poster: body.poster || "",
    season: body.season ?? 0,
    episode: body.episode ?? 0,
    episodeTitle: body.episodeTitle || "",
    nextSeason: body.nextSeason ?? 0,
    nextEpisode: body.nextEpisode ?? 0,
    positionSec: body.positionSec ?? 0,
    durationSec: body.durationSec ?? 0,
    state: body.state || "playing",
    deviceName: body.deviceName || "Apple TV",
  });
  res.json(result);
});

app.get("/api/playback/active", (req, res) => {
  const profileId = req.query.profileId ? String(req.query.profileId) : undefined;
  const ttlMs = Math.min(300_000, Math.max(5_000, Number(req.query.ttlMs || 45_000)));
  const sessions = db.listActiveSessions({ profileId, ttlMs });
  res.json({ count: sessions.length, sessions });
});

app.get("/api/series/:contentId/progress", (req, res) => {
  const contentId = decodeURIComponent(req.params.contentId);
  const profileId = String(req.query.profileId || "default");
  res.json(db.getSeriesProgress(contentId, { profileId }));
});

app.put("/api/progress/:contentId", (req, res) => {
  const contentId = decodeURIComponent(req.params.contentId);
  const body = req.body || {};
  const saved = db.upsertProgress({
    profileId: body.profileId || "default",
    contentId,
    contentType: body.contentType || "movie",
    title: body.title || "",
    poster: body.poster || "",
    season: body.season ?? 0,
    episode: body.episode ?? 0,
    episodeTitle: body.episodeTitle || "",
    positionSec: body.positionSec ?? 0,
    durationSec: body.durationSec ?? 0,
    completed: body.completed,
    deviceName: body.deviceName || "",
  });
  res.json(saved);
});

app.delete("/api/progress/:contentId", (req, res) => {
  const contentId = decodeURIComponent(req.params.contentId);
  const profileId = String(req.query.profileId || "default");
  const season = req.query.season !== undefined ? Number(req.query.season) : undefined;
  const episode = req.query.episode !== undefined ? Number(req.query.episode) : undefined;
  db.deleteProgress(contentId, { profileId, season, episode });
  res.json({ deleted: true });
});

app.get("/api/history", (req, res) => {
  const profileId = String(req.query.profileId || "default");
  const limit = Math.min(500, Number(req.query.limit || 100));
  res.json({ profileId, items: db.listHistory({ profileId, limit }) });
});

app.get("/api/calendar/upcoming", async (req, res) => {
  try {
    const profileId = String(req.query.profileId || "default");
    const tracked = db.listProgress({ profileId, includeCompleted: true, limit: 100 });
    const events = await tmdbProvider.getUpcomingCalendar(tracked);
    res.json({ profileId, tmdbEnabled: tmdbProvider.enabled, count: events.length, events });
  } catch (err) {
    res.status(500).json({ events: [], error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Provider & Domain-Rotation Management API
// ---------------------------------------------------------------------------

app.get("/api/providers", (_req, res) => {
  res.json({
    remoteConfigUrl: domainManager.remoteConfigUrl || null,
    providers: domainManager.getStatusSummary(),
  });
});

app.post("/api/providers/check", async (req, res) => {
  try {
    const onlyEnabled = req.body?.onlyEnabled !== false;
    const results = await domainManager.checkAll({ onlyEnabled });
    res.json({ checkedAt: Date.now(), results });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/providers/:id/domains", async (req, res) => {
  try {
    const { domains } = req.body || {};
    if (!Array.isArray(domains)) {
      return res.status(400).json({ error: "domains must be an array of URLs" });
    }
    const updated = domainManager.updateProviderDomains(req.params.id, domains);
    const check = await domainManager.checkProvider(req.params.id);
    res.json({ provider: updated, check });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/providers/:id/config", async (req, res) => {
  try {
    const updated = domainManager.updateProviderConfig(req.params.id, req.body || {});
    const check = await domainManager.checkProvider(req.params.id, { runDiscovery: false });
    res.json({ provider: updated, check });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get("/api/correlate/:type/:id", async (req, res) => {
  try {
    const { type } = req.params;
    const id = decodeURIComponent(req.params.id);
    const correlation = await cinebyProvider.inspectCorrelation(type, id);
    if (!correlation) return res.status(400).json({ error: "Unsupported content id format" });
    res.json(correlation);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/bindings", (req, res) => {
  const providerId = String(req.query.providerId || "cineby");
  const limit = Math.min(200, Number(req.query.limit || 100));
  res.json({ providerId, bindings: db.listMediaBindings(providerId, { limit }) });
});

app.post("/api/providers/:id/discover", async (req, res) => {
  try {
    const discovered = await domainManager.discoverDomains(req.params.id);
    const check = await domainManager.checkProvider(req.params.id, { runDiscovery: false });
    res.json({ discovered, check });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/providers/:id/scavenge", async (req, res) => {
  try {
    const scavenged = await domainManager.scavengeProactiveDomains(req.params.id);
    const check = await domainManager.checkProvider(req.params.id, { runDiscovery: false });
    res.json({ scavenged, check });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/providers/reload", async (_req, res) => {
  try {
    let remote = { synced: false };
    if (domainManager.remoteConfigUrl) {
      remote = await domainManager.syncRemoteConfig();
    } else {
      domainManager.loadConfig();
    }
    const checks = await domainManager.checkAll({ onlyEnabled: true });
    res.json({ reloaded: true, remote, checks });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[nuvio-companion] listening on http://0.0.0.0:${PORT}`);
  console.log(`[nuvio-companion] Nuvio/Stremio manifest: http://0.0.0.0:${PORT}/manifest.json`);
  console.log(`[nuvio-companion] SQLite DB: ${DB_PATH}`);
});
