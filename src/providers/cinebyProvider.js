import crypto from "node:crypto";
import { isAdUrl } from "../hlsProxy.js";

const STREAM_CACHE_TTL_MS = 5 * 60 * 1000;
const RUNTIME_CONFIG_TTL_MS = 30 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_EMBED_ORIGIN = "https://vidnest.fun";
const DEFAULT_API_ORIGIN = "https://promox.vidnest.fun";
const DEFAULT_CIPHER_KEY = "K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2";

// Verified multi-server backend routes (queried in parallel, then live-probed & ranked best-to-worst)
const BACKEND_SERVERS = [
  { id: "beta", name: "FlixHQ", moviePath: "/flixhq/movie/{tmdbId}", tvPath: "/flixhq/tv/{tmdbId}/{season}/{episode}" },
  { id: "catflix", name: "YFlix", moviePath: "/yflix/movie/{tmdbId}", tvPath: "/yflix/tv/{tmdbId}/{season}/{episode}" },
  { id: "filxer", name: "RogFlix", moviePath: "/rogflix/movie/{tmdbId}", tvPath: "/rogflix/tv/{tmdbId}/{season}/{episode}" },
  { id: "gama", name: "VidZee", moviePath: "/vidzee/movie/{tmdbId}", tvPath: "/vidzee/tv/{tmdbId}/{season}/{episode}" },
  { id: "lamda", name: "OPhim", moviePath: "/ophim/movie/{tmdbId}", tvPath: "/ophim/tv/{tmdbId}/{season}/{episode}" },
  { id: "delta", name: "AllMovies", moviePath: "/allmovies/movie/{tmdbId}", tvPath: "/allmovies/tv/{tmdbId}/{season}/{episode}" },
  { id: "hexa", name: "VidLink", moviePath: "/vidlink/movie/{tmdbId}", tvPath: "/vidlink/tv/{tmdbId}/{season}/{episode}" },
  { id: "zeta", name: "NextGen", moviePath: "/nextgencloudfabric/movie/{tmdbId}", tvPath: "/nextgencloudfabric/tv/{tmdbId}/{season}/{episode}" },
  { id: "sigma", name: "HollyMovie", moviePath: "/hollymoviehd/movie/{tmdbId}", tvPath: "/hollymoviehd/tv/{tmdbId}/{season}/{episode}" },
  { id: "alfa", name: "PrimeSrc-Voe", moviePath: "/primesrc/movie/{tmdbId}?embed=voe", tvPath: "/primesrc/tv/{tmdbId}/{season}/{episode}?embed=voe" },
  { id: "ophim", name: "PrimeSrc-Vidara", moviePath: "/primesrc/movie/{tmdbId}?embed=vidara", tvPath: "/primesrc/tv/{tmdbId}/{season}/{episode}?embed=vidara" },
];

async function probeStreamCandidate(stream) {
  const t0 = Date.now();
  try {
    const res = await fetch(stream.url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": USER_AGENT,
        ...(stream.headers || {}),
        ...(stream.isHls ? {} : { Range: "bytes=0-1023" }),
      },
      signal: AbortSignal.timeout(2500),
    });
    const cdnLatencyMs = Date.now() - t0;
    if (!res.ok) return { ...stream, _verified: false, _cdnMs: cdnLatencyMs };

    let detectedRes = 0;
    if (stream.isHls) {
      const txt = (await res.text()).slice(0, 8192);
      if (!txt.includes("#EXTM3U")) {
        return { ...stream, _verified: false, _cdnMs: cdnLatencyMs };
      }
      const matches = [...txt.matchAll(/RESOLUTION=\d+x(\d+)/g)].map((m) => Number(m[1]));
      if (matches.length > 0) detectedRes = Math.max(...matches);
    }

    let qualityLabel = stream.quality;
    let bonus = 0;
    // Strict resolution tier bands (100+ pts apart) so 4K ALWAYS beats 1080p,
    // and 1080p ALWAYS beats 720p; CDN speed breaks ties within the same tier.
    if (detectedRes >= 2000) { qualityLabel = "4K"; bonus = 500; }
    else if (detectedRes >= 1400) { qualityLabel = "1440p"; bonus = 400; }
    else if (detectedRes >= 1000) { qualityLabel = "1080p"; bonus = 300; }
    else if (detectedRes >= 700) { qualityLabel = "720p"; bonus = 120; }
    else if (detectedRes > 0) { qualityLabel = `${detectedRes}p`; bonus = 40; }

    // Within the same resolution tier, favor faster CDN and verified FlixHQ stability
    const speedBonus = cdnLatencyMs > 1800 ? -10 : Math.max(0, 35 - Math.floor(cdnLatencyMs / 60));
    const providerPriorityBonus = stream.server === "FlixHQ" ? 30 : stream.server === "AllMovies" ? 10 : 0;

    return {
      ...stream,
      quality: qualityLabel,
      name: `Cineby · ${stream.server} (${qualityLabel})`,
      title: `${stream.server} · ${qualityLabel} · ${cdnLatencyMs}ms`,
      _verified: true,
      _cdnMs: cdnLatencyMs,
      _qualityScore: (bonus || stream._qualityScore) + speedBonus + providerPriorityBonus + (stream.isHls ? 10 : 0),
    };
  } catch {
    return { ...stream, _verified: false, _cdnMs: Date.now() - t0 };
  }
}

export function scoreStreamQuality(label = "", url = "") {
  const text = `${label} ${url}`.toLowerCase();
  if (/(?:2160p|4k|uhd)/i.test(text)) return 500;
  if (/(?:1440p|2k)/i.test(text)) return 400;
  if (/(?:1080p|fhd|full\s*hd)/i.test(text)) return 300;
  if (/\bauto\b|adaptive|master\.(?:m3u8|txt)|\/hls\//i.test(text)) return 220;
  if (/(?:720p|\bhd\b)/i.test(text)) return 120;
  if (/(?:480p|\bsd\b)/i.test(text)) return 40;
  if (/(?:360p)/i.test(text)) return 20;
  return url.toLowerCase().includes(".m3u8") || url.toLowerCase().includes("/hls/") ? 200 : 140;
}

function parseStremioId(rawId, type = "movie") {
  const clean = decodeURIComponent(String(rawId || "")).trim();
  const parts = clean.split(":");

  if (parts[0] === "tmdb") {
    if (parts[1] === "movie" || parts[1] === "tv" || parts[1] === "series") {
      const mediaType = parts[1] === "movie" ? "movie" : "tv";
      return {
        canonicalContentId: `tmdb:${mediaType}:${parts[2] || ""}`,
        source: "tmdb",
        mediaType,
        tmdbId: parts[2] || "",
        imdbId: "",
        season: parts[3] ? Number(parts[3]) : null,
        episode: parts[4] ? Number(parts[4]) : null,
      };
    }
    const mediaType = type === "series" || type === "tv" ? "tv" : "movie";
    return {
      canonicalContentId: `tmdb:${mediaType}:${parts[1] || ""}`,
      source: "tmdb",
      mediaType,
      tmdbId: parts[1] || "",
      imdbId: "",
      season: parts[2] ? Number(parts[2]) : null,
      episode: parts[3] ? Number(parts[3]) : null,
    };
  }

  if (parts[0].startsWith("tt")) {
    const mediaType = type === "series" || type === "tv" || parts.length >= 3 ? "tv" : "movie";
    return {
      canonicalContentId: parts[0],
      source: "imdb",
      mediaType,
      tmdbId: "",
      imdbId: parts[0],
      season: parts[1] ? Number(parts[1]) : null,
      episode: parts[2] ? Number(parts[2]) : null,
    };
  }

  // Raw numeric TMDB id (e.g. "550")
  if (/^\d+$/.test(parts[0])) {
    const mediaType = type === "series" || type === "tv" ? "tv" : "movie";
    return {
      canonicalContentId: `tmdb:${mediaType}:${parts[0]}`,
      source: "tmdb",
      mediaType,
      tmdbId: parts[0],
      imdbId: "",
      season: parts[1] ? Number(parts[1]) : null,
      episode: parts[2] ? Number(parts[2]) : null,
    };
  }

  return null;
}

function withNonceUrl(url) {
  const n = crypto.randomBytes(16).toString("base64url");
  return `${url}${url.includes("?") ? "&" : "?"}_n=${encodeURIComponent(n)}`;
}

function decryptCipherPayload(json, key) {
  if (json && json.v === 2 && json.d && json.n) {
    const keyBuf = crypto.createHash("sha256").update(`${json.n}|${key}`).digest();
    const raw = Buffer.from(json.d, "base64url");
    const iv = raw.subarray(0, 12);
    const ciphertext = raw.subarray(12, raw.length - 16);
    const tag = raw.subarray(raw.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuf, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    return JSON.parse(plaintext);
  }
  return json;
}

function extractStreamsFromDecrypted(payload, server, embedOrigin) {
  const streams = [];
  if (!payload || typeof payload !== "object") return streams;

  const baseHeaders = {
    "User-Agent": USER_AGENT,
    Referer: `${embedOrigin}/`,
    Origin: embedOrigin,
    ...(payload.headers && typeof payload.headers === "object" ? payload.headers : {}),
  };

  const subtitles = Array.isArray(payload.subtitles)
    ? payload.subtitles
        .filter((s) => s?.url && /^https?:\/\//i.test(s.url))
        .map((s, i) => ({
          id: s.id || `sub-${i}`,
          url: s.url,
          lang: s.lang || s.language || s.label || "en",
        }))
    : [];

  const pushCandidate = (url, quality, itemHeaders = {}, streamType = "") => {
    if (!url || !/^https?:\/\//i.test(url) || isAdUrl(url)) return;
    const isHls =
      streamType === "hls" ||
      url.toLowerCase().includes(".m3u8") ||
      url.toLowerCase().includes("/hls/") ||
      url.toLowerCase().includes("master.txt");
    const mergedHeaders = { ...baseHeaders, ...(itemHeaders || {}) };
    const qLabel = quality && quality !== "auto" ? String(quality) : isHls ? "Auto HD" : "HD";

    streams.push({
      server: server.name,
      name: `Cineby · ${server.name} (${qLabel})`,
      title: `${server.name} · ${isHls ? "HLS" : "MP4"}`,
      url,
      isHls,
      quality: qLabel,
      headers: mergedHeaders,
      ...(subtitles.length > 0 ? { subtitles } : {}),
      _qualityScore: scoreStreamQuality(qLabel, url) + (isHls ? 10 : 0),
      behaviorHints: {
        notWebReady: true,
        proxyHeaders: { request: mergedHeaders },
      },
    });
  };

  if (typeof payload.url === "string") {
    pushCandidate(payload.url, payload.quality || "auto", payload.headers, payload.type);
  }
  const list = Array.isArray(payload.streams)
    ? payload.streams
    : Array.isArray(payload.sources)
      ? payload.sources
      : [];
  for (const item of list) {
    const u = item?.url || item?.file || item?.hls || item?.src;
    pushCandidate(u, item?.quality || item?.language || "auto", item?.headers, item?.type);
  }

  return streams;
}

export class CinebyProvider {
  constructor({ id = "cineby", domainManager, db = null, tmdbProvider = null }) {
    this.id = id;
    this.domainManager = domainManager;
    this.db = db;
    this.tmdbProvider = tmdbProvider;
    this.cache = new Map();
    this.inFlight = new Map();
    this.serverCooldownUntil = new Map();
    this.failedStreamUrls = new Map();
    this.runtime = {
      embedOrigin: DEFAULT_EMBED_ORIGIN,
      apiOrigin: DEFAULT_API_ORIGIN,
      cipherKey: DEFAULT_CIPHER_KEY,
      refreshedAt: 0,
    };
  }

  get config() {
    return this.domainManager.getProviderConfig(this.id);
  }

  get enabled() {
    return Boolean(this.config?.enabled ?? true);
  }

  reportStreamFailure(url) {
    if (!url) return;
    this.failedStreamUrls.set(url, (this.failedStreamUrls.get(url) || 0) + 1);
  }

  /**
   * Dynamically discovers the current embed origin, API origin, and v2 cipher key
   * from the live Cineby frontend & embed chunks so domain/key rotations self-heal.
   */
  async refreshRuntimeConfig({ force = false } = {}) {
    if (!force && Date.now() - this.runtime.refreshedAt < RUNTIME_CONFIG_TTL_MS) {
      return this.runtime;
    }

    try {
      const mirrors = this.domainManager.getHealthyDomains(this.id);
      let embedOrigin = this.runtime.embedOrigin;

      // 1. Discover embed origin from active Cineby Watch bundle
      for (const mirror of mirrors.slice(0, 3)) {
        try {
          const homeHtml = await (await fetch(mirror, {
            headers: { "User-Agent": USER_AGENT },
            signal: AbortSignal.timeout(5000),
          })).text();
          const mainScript = homeHtml.match(/src="(\/assets\/main-[^"]+\.js)"/)?.[1];
          if (!mainScript) continue;
          const mainJs = await (await fetch(`${mirror}${mainScript}`, {
            headers: { "User-Agent": USER_AGENT },
            signal: AbortSignal.timeout(5000),
          })).text();
          const watchChunk = mainJs.match(/Watch-[A-Za-z0-9_-]+\.js/)?.[0];
          if (!watchChunk) continue;
          const watchJs = await (await fetch(`${mirror}/assets/${watchChunk}`, {
            headers: { "User-Agent": USER_AGENT },
            signal: AbortSignal.timeout(5000),
          })).text();
          const foundEmbed = watchJs.match(/="(https:\/\/[a-z0-9.-]+)"\s*;function\s+\w+\([^)]*\)\{try\{const\{hostname/)?.[1];
          if (foundEmbed) {
            embedOrigin = foundEmbed;
            break;
          }
        } catch {
          // try next mirror
        }
      }

      // 2. Discover API origin + cipher key from embed Next.js chunks
      const embedHtml = await (await fetch(`${embedOrigin}/movie/550`, {
        headers: { "User-Agent": USER_AGENT, Referer: `${mirrors[0] || "https://cineby.tech"}/` },
        signal: AbortSignal.timeout(6000),
      })).text();
      const chunkMatches = [...embedHtml.matchAll(/\/_next\/static\/chunks\/[a-f0-9]+\.js/g)].map((m) => m[0]);
      for (const chunkPath of [...new Set(chunkMatches)].slice(0, 12)) {
        try {
          const js = await (await fetch(`${embedOrigin}${chunkPath}`, {
            headers: { "User-Agent": USER_AGENT },
            signal: AbortSignal.timeout(5000),
          })).text();
          if (!js.includes("decryptCipherResponse")) continue;
          const m = js.match(/let\s+\w+="([A-Za-z0-9_-]{32,64})",\w+="(https:\/\/[^"]+)"/);
          if (m) {
            this.runtime = {
              embedOrigin,
              apiOrigin: m[2].replace(/\/+$/, ""),
              cipherKey: m[1],
              refreshedAt: Date.now(),
            };
            return this.runtime;
          }
        } catch {
          // continue
        }
      }
      this.runtime.embedOrigin = embedOrigin;
      this.runtime.refreshedAt = Date.now();
    } catch {
      this.runtime.refreshedAt = Date.now();
    }

    return this.runtime;
  }

  async #resolveIdentity(type, stremioId) {
    const parsed = parseStremioId(stremioId, type);
    if (!parsed) return null;

    const identity = { ...parsed };
    if (!identity.tmdbId && identity.imdbId && this.tmdbProvider?.enabled) {
      const hit = await this.tmdbProvider.findByImdbId(identity.imdbId, type).catch(() => null);
      if (hit) {
        identity.tmdbId = hit.tmdbId;
        identity.mediaType = hit.mediaType;
      }
    }
    return identity;
  }

  async #queryServer(server, identity, runtime, { ignoreCooldown = false } = {}) {
    if (!ignoreCooldown) {
      const coolUntil = this.serverCooldownUntil.get(server.id) || 0;
      if (Date.now() < coolUntil) return [];
    }

    const tpl = identity.mediaType === "tv" ? server.tvPath : server.moviePath;
    const path = tpl
      .replace(/\{tmdbId\}/g, encodeURIComponent(identity.tmdbId))
      .replace(/\{season\}/g, encodeURIComponent(String(identity.season ?? 1)))
      .replace(/\{episode\}/g, encodeURIComponent(String(identity.episode ?? 1)));

    const url = withNonceUrl(`${runtime.apiOrigin}${path}`);
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": USER_AGENT,
          Referer: `${runtime.embedOrigin}/`,
          Origin: runtime.embedOrigin,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(5500),
      });
      if (res.status === 429 || res.status === 503) {
        const retrySec = Number(res.headers.get("retry-after") || 0);
        this.serverCooldownUntil.set(
          server.id,
          Date.now() + (retrySec > 0 ? Math.min(300_000, retrySec * 1000) : RATE_LIMIT_COOLDOWN_MS)
        );
        return [];
      }
      if (!res.ok) return [];

      const json = await res.json();
      const decrypted = decryptCipherPayload(json, runtime.cipherKey);
      return extractStreamsFromDecrypted(decrypted, server, runtime.embedOrigin);
    } catch {
      return [];
    }
  }

  #finalizeStreams(streams, { proxyBaseUrl = "" } = {}) {
    const adBlockEnabled = this.config?.adBlock !== false;
    const deduped = new Map();
    for (const s of streams) {
      if (!s?.url || (adBlockEnabled && isAdUrl(s.url))) continue;
      if (!deduped.has(s.url)) deduped.set(s.url, s);
    }

    const ranked = [...deduped.values()].sort((a, b) => {
      const failA = this.failedStreamUrls.get(a.url) || 0;
      const failB = this.failedStreamUrls.get(b.url) || 0;
      if (failA !== failB) return failA - failB;
      if (Boolean(a._verified) !== Boolean(b._verified)) return a._verified ? -1 : 1;
      if ((b._qualityScore || 0) !== (a._qualityScore || 0)) {
        return (b._qualityScore || 0) - (a._qualityScore || 0);
      }
      return (a._cdnMs || 9999) - (b._cdnMs || 9999);
    });

    return ranked.map((s) => {
      const { _qualityScore, _verified, _cdnMs, ...clean } = s;
      if (adBlockEnabled && proxyBaseUrl && clean.isHls) {
        const reqHeaders = clean.headers || clean.behaviorHints?.proxyHeaders?.request || {};
        const params = new URLSearchParams({ url: clean.url });
        if (reqHeaders.Referer) params.set("referer", reqHeaders.Referer);
        if (reqHeaders.Origin) params.set("origin", reqHeaders.Origin);
        return {
          ...clean,
          directUrl: clean.url,
          url: `${proxyBaseUrl}?${params.toString()}`,
        };
      }
      return clean;
    });
  }

  async getStreams(type, stremioId, { proxyBaseUrl = "" } = {}) {
    if (!this.enabled) return [];

    const identity = await this.#resolveIdentity(type, stremioId);
    if (!identity || !identity.tmdbId) return [];

    const cacheKey = `${identity.mediaType}:${identity.tmdbId}:${identity.season ?? 0}:${identity.episode ?? 0}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return this.#finalizeStreams(cached.streams, { proxyBaseUrl });
    }

    if (this.inFlight.has(cacheKey)) {
      const raw = await this.inFlight.get(cacheKey);
      return this.#finalizeStreams(raw, { proxyBaseUrl });
    }

    const work = (async () => {
      // Query top servers in parallel for instant playback startup
      let runtime = this.runtime;
      const results = await Promise.all(
        BACKEND_SERVERS.map((srv) => this.#queryServer(srv, identity, runtime))
      );
      let collected = results.flat();

      // Self-heal: if zero streams returned, clear transient cooldowns, refresh runtime config, and retry all servers once
      if (collected.length === 0) {
        this.serverCooldownUntil.clear();
        runtime = await this.refreshRuntimeConfig({ force: true });
        const retryResults = await Promise.all(
          BACKEND_SERVERS.map((srv) => this.#queryServer(srv, identity, runtime, { ignoreCooldown: true }))
        );
        collected = retryResults.flat();
      }

      // Live-probe all candidate playlists in parallel (2.5s max) to drop dead 403/502
      // streams and rank strictly from BEST (4K/1080p + lowest CDN ms) to WORST.
      if (collected.length > 0) {
        const probed = await Promise.all(collected.map((s) => probeStreamCandidate(s)));
        const verified = probed.filter((s) => s._verified);
        collected = verified.length > 0 ? verified : probed;

        this.db?.upsertMediaBinding({
          providerId: this.id,
          contentId: identity.canonicalContentId,
          mediaType: identity.mediaType,
          tmdbId: identity.tmdbId,
          imdbId: identity.imdbId,
          domain: runtime.apiOrigin,
          endpointProfile: collected[0].server || "FlixHQ",
        });
        this.cache.set(cacheKey, { streams: collected, expiresAt: Date.now() + STREAM_CACHE_TTL_MS });
      }
      return collected;
    })();

    this.inFlight.set(cacheKey, work);
    try {
      const raw = await work;
      return this.#finalizeStreams(raw, { proxyBaseUrl });
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  async inspectCorrelation(type, stremioId) {
    const identity = await this.#resolveIdentity(type, stremioId);
    if (!identity) return null;
    return {
      identity,
      runtime: {
        embedOrigin: this.runtime.embedOrigin,
        apiOrigin: this.runtime.apiOrigin,
      },
      activeDomain: this.domainManager.getActiveDomain(this.id),
      healthyDomains: this.domainManager.getHealthyDomains(this.id),
      binding: this.db?.getMediaBinding(this.id, identity.canonicalContentId) || null,
    };
  }
}
