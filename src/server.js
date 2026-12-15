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
import { handleHlsProxyRequest, handleSegmentProxyRequest, handleTsRemuxSegmentRequest } from "./hlsProxy.js";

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

// Keep embed origin, stream API host, and cipher key continuously synced in the background
setTimeout(() => {
  cinebyProvider.refreshRuntimeConfig({ force: true }).catch(() => {});
}, 3000);
const runtimeRefreshTimer = setInterval(() => {
  cinebyProvider.refreshRuntimeConfig({ force: true }).catch(() => {});
}, 30 * 60 * 1000);
runtimeRefreshTimer.unref();

// Proactively sweep candidate TLDs every 6 hours even while current mirrors are healthy
const proactiveSweepTimer = setInterval(() => {
  domainManager.scavengeProactiveDomains("cineby").catch(() => {});
}, 6 * 60 * 60 * 1000);
proactiveSweepTimer.unref();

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
app.get("/proxy/hls/:filename", handleHlsProxyRequest);
app.get("/proxy/seg/:filename", handleSegmentProxyRequest);
app.get("/proxy/seg-ts/:filename", handleTsRemuxSegmentRequest);

app.post("/api/streams/report-failure", (req, res) => {
  const url = String(req.body?.url || "");
  if (!url) return res.status(400).json({ error: "url is required" });
  cinebyProvider.reportStreamFailure(url);
  res.json({ recorded: true });
});

app.post("/api/client-log", (req, res) => {
  const tag = String(req.body?.tag || "client");
  const msg = String(req.body?.msg || "");
  if (msg) console.log(`[${tag}] ${msg}`);
  res.json({ ok: true });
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
// User Profiles / Accounts API (Separate Watch History & My List)
// ---------------------------------------------------------------------------

// Curated streaming-service profile avatars (Netflix, Prime Video, HBO, Apple TV+ — zero Disney!)
const AVATAR_SHOW_GROUPS = [
  {
    category: "Netflix",
    shows: [
      { id: 66732, name: "Stranger Things" },
      { id: 93405, name: "Squid Game" },
      { id: 119051, name: "Wednesday" },
      { id: 1396, name: "Breaking Bad" },
      { id: 71912, name: "The Witcher" },
      { id: 111110, name: "One Piece" },
      { id: 94605, name: "Arcane" },
      { id: 71446, name: "Money Heist" },
      { id: 60574, name: "Peaky Blinders" },
      { id: 91239, name: "Bridgerton" },
      { id: 42009, name: "Black Mirror" },
      { id: 70523, name: "Dark" },
      { id: 69740, name: "Ozark" },
      { id: 77169, name: "Cobra Kai" },
      { id: 105248, name: "Cyberpunk: Edgerunners" },
      { id: 63351, name: "Narcos" },
    ],
  },
  {
    category: "Prime Video",
    shows: [
      { id: 76479, name: "The Boys" },
      { id: 106379, name: "Fallout" },
      { id: 95557, name: "Invincible" },
      { id: 108978, name: "Reacher" },
      { id: 84773, name: "The Rings of Power" },
      { id: 63639, name: "The Expanse" },
      { id: 205715, name: "Gen V" },
      { id: 67070, name: "Fleabag" },
      { id: 70796, name: "Mrs. Maisel" },
      { id: 73375, name: "Jack Ryan" },
      { id: 135934, name: "Vox Machina" },
      { id: 71915, name: "Good Omens" },
    ],
  },
  {
    category: "HBO & Apple TV+",
    shows: [
      { id: 100088, name: "The Last of Us" },
      { id: 1399, name: "Game of Thrones" },
      { id: 94997, name: "House of the Dragon" },
      { id: 1398, name: "The Sopranos" },
      { id: 76331, name: "Succession" },
      { id: 111803, name: "The White Lotus" },
      { id: 46648, name: "True Detective" },
      { id: 95396, name: "Severance" },
      { id: 97546, name: "Ted Lasso" },
      { id: 125988, name: "Silo" },
      { id: 95480, name: "Slow Horses" },
      { id: 93740, name: "Foundation" },
    ],
  },
];

const VIVID_ORIGINAL_AVATARS = [
  { id: "vivid-fox", name: "Cyber Fox", file: "cyber-fox.jpg" },
  { id: "vivid-astro", name: "Cosmic Astro", file: "cosmic-astronaut.jpg" },
  { id: "vivid-cat", name: "Midnight Cat", file: "midnight-cat.jpg" },
  { id: "vivid-robot", name: "Prismatic Bot", file: "prismatic-robot.jpg" },
  { id: "vivid-shiba", name: "Samurai Shiba", file: "samurai-shiba.jpg" },
  { id: "vivid-owl", name: "Aviator Owl", file: "aviator-owl.jpg" },
];

let avatarCatalogCache = { expiresAt: 0, groups: [] };

async function buildStreamingAvatarGroups() {
  if (avatarCatalogCache.groups.length > 0 && Date.now() < avatarCatalogCache.expiresAt) {
    return avatarCatalogCache.groups;
  }
  const groups = [];
  for (const grp of AVATAR_SHOW_GROUPS) {
    const resolved = await Promise.all(
      grp.shows.map(async (s) => {
        try {
          const meta = await tmdbProvider.getMeta(`tmdb:tv:${s.id}`, "series");
          const img = meta?.poster || meta?.cast?.[0]?.profile || meta?.background;
          if (!img) return null;
          return { id: `${grp.category.toLowerCase()}-${s.id}`, name: s.name, url: img };
        } catch {
          return null;
        }
      })
    );
    const items = resolved.filter(Boolean);
    if (items.length > 0) {
      groups.push({ category: grp.category, items });
    }
  }
  avatarCatalogCache = { groups, expiresAt: Date.now() + 6 * 60 * 60 * 1000 };
  return groups;
}

// Pre-warm avatar catalog right after server boot so Account Editor opens instantly
setTimeout(() => {
  buildStreamingAvatarGroups().catch(() => {});
}, 4000);

app.get("/api/profiles/avatars", async (req, res) => {
  try {
    const hostHeader = req.get("host") || `localhost:${PORT}`;
    const origin = `${req.protocol}://${hostHeader}`;
    const vividGroup = {
      category: "Vivid Originals",
      items: VIVID_ORIGINAL_AVATARS.map((a) => ({
        id: a.id,
        name: a.name,
        url: `${origin}/avatars/${a.file}`,
      })),
    };
    const streamingGroups = await buildStreamingAvatarGroups();
    res.json({ groups: [vividGroup, ...streamingGroups] });
  } catch (err) {
    res.status(500).json({ groups: [], error: err.message });
  }
});

const DAVE_TV_IPS = new Set(["192.168.1.252"]);
const MOM_ONLY_TV_IPS = new Set(["192.168.1.230", "192.168.1.231"]);

function filterProfilesForClient(req, list) {
  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "")
    .replace(/^::ffff:/, "")
    .split(",")[0]
    .trim();
  const deviceHint = String(req.query?.device || "").trim().toLowerCase();

  if (DAVE_TV_IPS.has(ip) || deviceHint === "dave") {
    return list.filter((p) => String(p.name || "").trim().toLowerCase() !== "mom");
  }
  if (MOM_ONLY_TV_IPS.has(ip) || deviceHint === "samsung" || deviceHint === "mom") {
    return list.filter((p) => p.id !== "default" && String(p.name || "").trim().toLowerCase() !== "david");
  }
  return list;
}

app.get("/api/profiles", (req, res) => {
  const filtered = filterProfilesForClient(req, db.listProfiles());
  res.json({ profiles: filtered });
});

app.post("/api/profiles", (req, res) => {
  try {
    const cleanName = String(req.body?.name || "").trim();
    // Ensure any account named "Mom" (case-insensitive) shares a single canonical profile ID across TVs
    if (cleanName.toLowerCase() === "mom") {
      const existingMom = db.listProfiles().find((p) => String(p.name || "").trim().toLowerCase() === "mom");
      if (existingMom) {
        const updated = db.updateProfile(existingMom.id, {
          name: cleanName,
          avatarColor: req.body?.avatarColor || existingMom.avatar_color,
          avatarUrl: req.body?.avatarUrl !== undefined ? req.body.avatarUrl : existingMom.avatar_url,
        });
        return res.json({ profile: updated || existingMom, profiles: db.listProfiles() });
      }
    }
    const profile = db.createProfile({
      name: cleanName,
      avatarColor: req.body?.avatarColor || "blue",
      avatarUrl: req.body?.avatarUrl || "",
    });
    res.json({ profile, profiles: db.listProfiles() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch("/api/profiles/:id", (req, res) => {
  const updated = db.updateProfile(decodeURIComponent(req.params.id), {
    name: req.body?.name,
    avatarColor: req.body?.avatarColor,
    avatarUrl: req.body?.avatarUrl,
  });
  if (!updated) return res.status(404).json({ error: "Profile not found" });
  res.json({ profile: updated, profiles: db.listProfiles() });
});

app.delete("/api/profiles/:id", (req, res) => {
  try {
    db.deleteProfile(decodeURIComponent(req.params.id));
    res.json({ deleted: true, profiles: db.listProfiles() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Direct Cineby Native App Endpoints (Home, Discover, Search, Details, Play)
// ---------------------------------------------------------------------------

app.get("/api/home", async (req, res) => {
  try {
    const profileId = String(req.query.profileId || "default");
    const allProgress = db.listProgress({ profileId, includeCompleted: false, limit: 40 });
    const allTracked = db.listProgress({ profileId, includeCompleted: true, limit: 80 });
    const continueWatching = allProgress.filter((r) => r.position_sec > 5 || (r.season === 0 && r.episode === 0));
    const baseNextUp = allProgress.filter((r) => (r.season > 0 || r.episode > 0) && r.position_sec <= 5);
    const newlyAired = tmdbProvider.enabled
      ? await tmdbProvider.getNewlyAiredNextUp(allTracked).catch(() => [])
      : [];
    const seenNext = new Set([...continueWatching.map((r) => r.content_id), ...baseNextUp.map((r) => r.content_id)]);
    const nextUp = [...baseNextUp, ...newlyAired.filter((r) => !seenNext.has(r.content_id))];

    let shelves = [];
    let hero = null;
    if (tmdbProvider.enabled) {
      const [whatsHot, popMovies, popSeries, upMovies, upSeries] = await Promise.all([
        tmdbProvider.getCatalog({ category: "trending_all" }).catch(() => []),
        tmdbProvider.getCatalog({ type: "movie", category: "popular" }).catch(() => []),
        tmdbProvider.getCatalog({ type: "series", category: "popular" }).catch(() => []),
        tmdbProvider.getCatalog({ type: "movie", category: "upcoming" }).catch(() => []),
        tmdbProvider.getCatalog({ type: "series", category: "upcoming" }).catch(() => []),
      ]);
      const releasedCandidates = [...whatsHot, ...popMovies, ...popSeries].filter(
        (m) => m.background && !m.isUnreleased
      );
      const watchedIds = new Set(allProgress.map((p) => p.content_id));
      hero =
        releasedCandidates.find((m) => !watchedIds.has(m.id) && Number(m.imdbRating || 0) >= 7.2) ||
        releasedCandidates.find((m) => !watchedIds.has(m.id)) ||
        releasedCandidates[0] ||
        null;
      shelves = [
        { id: "whats_hot", title: "What's Hot", items: whatsHot },
        { id: "popular_movies", title: "Popular Movies", items: popMovies },
        { id: "popular_series", title: "Popular Series", items: popSeries },
        { id: "upcoming_movies", title: "Upcoming Movies", items: upMovies },
        { id: "upcoming_series", title: "Upcoming Series", items: upSeries },
      ].filter((s) => s.items.length > 0);
    }

    res.json({
      hero,
      continueWatching,
      nextUp,
      networks: Object.keys(CATALOG_NETWORKS),
      studios: Object.keys(CATALOG_STUDIOS),
      shelves,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/shelf/:id", async (req, res) => {
  try {
    const id = String(req.params.id || "");
    const skip = Number(req.query.skip || 0);
    if (!tmdbProvider.enabled) return res.json({ id, items: [] });

    let items = [];
    if (id === "whats_hot") {
      items = await tmdbProvider.getCatalog({ category: "trending_all", skip });
    } else if (id === "popular_movies") {
      items = await tmdbProvider.getCatalog({ type: "movie", category: "popular", skip });
    } else if (id === "popular_series") {
      items = await tmdbProvider.getCatalog({ type: "series", category: "popular", skip });
    } else if (id === "upcoming_movies") {
      items = await tmdbProvider.getCatalog({ type: "movie", category: "upcoming", skip });
    } else if (id === "upcoming_series") {
      items = await tmdbProvider.getCatalog({ type: "series", category: "upcoming", skip });
    }
    res.json({ id, skip, items });
  } catch (err) {
    res.status(500).json({ id: req.params.id, items: [], error: err.message });
  }
});

app.get("/api/discover/filters", (_req, res) => {
  res.json({
    studios: Object.keys(CATALOG_STUDIOS),
    networks: Object.keys(CATALOG_NETWORKS),
    movieGenres: Object.keys(MOVIE_GENRES),
    tvGenres: Object.keys(TV_GENRES),
  });
});

app.get("/api/discover/items", async (req, res) => {
  try {
    const kind = String(req.query.kind || "discover");
    const type = String(req.query.type || "movie");
    const name = String(req.query.name || "");
    const network = String(req.query.network || (kind === "network" ? name : ""));
    const studio = String(req.query.studio || (kind === "studio" ? name : ""));
    const genres = String(req.query.genres || (kind === "genre" ? name : ""));
    const sortBy = String(req.query.sortBy || "popularity.desc");
    const minRating = Number(req.query.minRating || 0);
    const minVotes = Number(req.query.minVotes || 0);
    const skip = Number(req.query.skip || 0);

    const items = await tmdbProvider.getCatalog({
      type: network ? "series" : studio ? "movie" : type,
      category: "discover",
      network,
      studio,
      genres,
      sortBy,
      minRating,
      minVotes,
      skip,
    });
    res.json({ kind, type, name, items });
  } catch (err) {
    res.status(500).json({ items: [], error: err.message });
  }
});

app.get("/api/search", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const minRating = Number(req.query.minRating || 0);
    const minVotes = Number(req.query.minVotes || 0);
    const genresParam = String(req.query.genres || req.query.genre || "").trim();
    const genreList = genresParam
      .split(",")
      .map((s) => s.trim())
      .filter((g) => g && g !== "All");
    const sortBy = String(req.query.sortBy || "relevance");
    if (!q || !tmdbProvider.enabled) return res.json({ query: q, movies: [], series: [] });
    let [movies, series] = await Promise.all([
      tmdbProvider.getCatalog({ type: "movie", search: q }).catch(() => []),
      tmdbProvider.getCatalog({ type: "series", search: q }).catch(() => []),
    ]);

    const applyFilters = (list, isTv) => {
      let out = list;
      if (minRating > 0) {
        out = out.filter((m) => Number(m.imdbRating || 0) >= minRating);
      }
      if (minVotes > 0) {
        out = out.filter((m) => Number(m.voteCount || 0) >= minVotes);
      }
      if (genreList.length > 0) {
        const gMap = isTv ? TV_GENRES : MOVIE_GENRES;
        const requiredIds = genreList.map((g) => gMap[g] || MOVIE_GENRES[g] || TV_GENRES[g]).filter(Boolean);
        if (requiredIds.length > 0) {
          out = out.filter(
            (m) => Array.isArray(m.genreIds) && requiredIds.every((id) => m.genreIds.includes(id))
          );
        }
      }
      if (sortBy === "rating") {
        out = [...out].sort((a, b) => Number(b.imdbRating || 0) - Number(a.imdbRating || 0));
      } else if (sortBy === "votes") {
        out = [...out].sort((a, b) => Number(b.voteCount || 0) - Number(a.voteCount || 0));
      } else if (sortBy === "newest") {
        out = [...out].sort((a, b) => String(b.releaseDate || "").localeCompare(String(a.releaseDate || "")));
      } else {
        // Default search ranking: newest + most popular releases first (with exact-title boost)
        const qLower = q.toLowerCase();
        const curYear = new Date().getFullYear();
        const score = (m) => {
          const votes = Number(m.voteCount || 0);
          const rating = Number(m.imdbRating || 0);
          const nameLower = String(m.name || "").trim().toLowerCase();
          const exactBonus = nameLower === qLower ? 28 : nameLower.startsWith(qLower) ? 10 : 0;
          const popScore = Math.log10(votes + 1) * 18;
          const year = parseInt(String(m.releaseDate || m.releaseInfo || "").slice(0, 4), 10) || 1990;
          const age = Math.max(0, curYear - Math.min(curYear, year));
          const recencyScore = m.isUnreleased ? 8 : Math.max(0, 32 - age * 1.4);
          const qualityBonus = rating > 0 ? rating * 1.5 : 0;
          const posterPenalty = m.poster ? 0 : -25;
          return exactBonus + popScore + recencyScore + qualityBonus + posterPenalty;
        };
        out = [...out].sort((a, b) => score(b) - score(a));
      }
      return out;
    };

    movies = applyFilters(movies, false);
    series = applyFilters(series, true);
    res.json({ query: q, movies, series });
  } catch (err) {
    res.status(500).json({ movies: [], series: [], error: err.message });
  }
});

app.get("/api/details/:type/:id", async (req, res) => {
  try {
    const type = req.params.type === "series" || req.params.type === "tv" ? "series" : "movie";
    const rawId = decodeURIComponent(req.params.id);
    const stremioId = rawId.startsWith("tmdb:") ? rawId : `tmdb:${type === "series" ? "tv" : "movie"}:${rawId}`;
    const meta = await tmdbProvider.getMeta(stremioId, type);
    if (!meta) return res.status(404).json({ error: "Not found" });

    const profileId = String(req.query.profileId || "default");
    let episodes = [];
    let seriesProgress = null;
    let resume = null;

    if (type === "series") {
      seriesProgress = db.getSeriesProgress(meta.id, { profileId });
      const targetSeason = Number(req.query.season || seriesProgress?.resume?.season || meta.seasons?.[0]?.seasonNumber || 1);
      const tmdbNum = meta.id.split(":")[2];
      episodes = await tmdbProvider.getSeasonEpisodes(tmdbNum, targetSeason).catch(() => []);
      resume = seriesProgress?.resume || null;
    } else {
      resume = db.getProgress(meta.id, { profileId, season: 0, episode: 0 });
    }

    const isFavorite = db.isFavorite(meta.id, { profileId });
    res.json({ meta, episodes, resume, seriesProgress, isFavorite });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/favorites", (req, res) => {
  const profileId = String(req.query.profileId || "default");
  const rows = db.listFavorites({ profileId });
  const items = rows.map((r) => ({
    id: r.content_id,
    type: r.content_type,
    name: r.title,
    poster: r.poster || undefined,
    background: r.background || undefined,
    releaseInfo: r.release_info || undefined,
    imdbRating: r.imdb_rating || undefined,
  }));
  res.json({ items });
});

app.post("/api/favorites", (req, res) => {
  const b = req.body || {};
  if (!b.contentId) return res.status(400).json({ error: "contentId is required" });
  db.addFavorite({
    profileId: b.profileId || "default",
    contentId: String(b.contentId),
    contentType: b.contentType || "movie",
    title: b.title || "",
    poster: b.poster || "",
    background: b.background || "",
    releaseInfo: b.releaseInfo || "",
    imdbRating: b.imdbRating || "",
  });
  res.json({ isFavorite: true });
});

app.delete("/api/favorites/:contentId", (req, res) => {
  const contentId = decodeURIComponent(req.params.contentId);
  const profileId = String(req.query.profileId || "default");
  db.removeFavorite(contentId, { profileId });
  res.json({ isFavorite: false });
});

app.get("/api/play/:type/:id", async (req, res) => {
  try {
    const type = req.params.type === "series" || req.params.type === "tv" ? "series" : "movie";
    const rawId = decodeURIComponent(req.params.id);
    const season = req.query.season ? Number(req.query.season) : null;
    const episode = req.query.episode ? Number(req.query.episode) : null;
    const profileId = String(req.query.profileId || "default");

    let lookupId = rawId;
    if (type === "series" && season && episode && !rawId.includes(`:${season}:${episode}`)) {
      lookupId = `${rawId}:${season}:${episode}`;
    }

    const hostHeader = req.get("host") || `localhost:${PORT}`;
    const proxyBaseUrl = `${req.protocol}://${hostHeader}/proxy/hls`;
    const streams = await cinebyProvider.getStreams(type, lookupId, { proxyBaseUrl });

    const canonicalId = rawId.startsWith("tmdb:")
      ? rawId.split(":").slice(0, 3).join(":")
      : `tmdb:${type === "series" ? "tv" : "movie"}:${rawId}`;
    const progress = db.getProgress(canonicalId, {
      profileId,
      season: season || 0,
      episode: episode || 0,
    });

    res.json({
      contentId: canonicalId,
      type,
      season: season || 0,
      episode: episode || 0,
      resumePositionSec: progress && !progress.completed ? progress.position_sec : 0,
      streams,
    });
  } catch (err) {
    res.status(500).json({ streams: [], error: err.message });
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
