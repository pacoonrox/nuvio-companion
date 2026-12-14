/**
 * Cineby / Cinemeby domain-rotating & format-resilient stream provider.
 *
 * 3-Tier Media <-> Domain Correlation Engine:
 *   Tier 1 (Canonical ID): Maps catalog TMDB / IMDb IDs directly across any
 *     rotated domain or subdomain using ordered multi-format endpoint templates.
 *   Tier 2 (Search & Fuzzy Slug): If a mirror switches to internal site IDs or
 *     slugs instead of TMDB IDs, queries configured searchEndpoints by title +
 *     year, matches the best result, and resolves streams via {siteId}/{siteSlug}.
 *   Tier 3 (SQLite Binding Cache): Persists verified (content_id <-> domain,
 *     site_id, site_slug, endpoint_profile) in media_domain_bindings so series
 *     episodes and repeat plays resolve instantly and re-bind cleanly on rotation.
 */

const STREAM_CACHE_TTL_MS = 5 * 60 * 1000;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DEFAULT_MOVIE_ENDPOINTS = [
  "/api/sources/movie/{tmdbId}",
  "/api/v1/movie/{tmdbId}/streams",
  "/api/movie/{tmdbId}",
  "/movie/{tmdbId}",
  "/api/sources/movie/{siteId}",
  "/watch/movie/{siteSlug}",
];

const DEFAULT_TV_ENDPOINTS = [
  "/api/sources/tv/{tmdbId}/{season}/{episode}",
  "/api/v1/tv/{tmdbId}/{season}/{episode}/streams",
  "/api/tv/{tmdbId}/{season}/{episode}",
  "/tv/{tmdbId}/{season}/{episode}",
  "/api/sources/tv/{siteId}/{season}/{episode}",
  "/watch/tv/{siteSlug}/{season}/{episode}",
];

const DEFAULT_SEARCH_ENDPOINTS = [
  "/api/search?q={query}",
  "/api/v1/search?query={query}",
];

function normalizeTitle(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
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
    const mediaType = type === "series" ? "tv" : "movie";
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
    const mediaType = type === "series" || parts.length >= 3 ? "tv" : "movie";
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

  return null;
}

function interpolateTemplate(template, vars) {
  const t = String(template || "");
  if (t.includes("{tmdbId}") && !vars.tmdbId) return null;
  if (t.includes("{imdbId}") && !vars.imdbId) return null;
  if (t.includes("{siteId}") && !vars.siteId) return null;
  if (t.includes("{siteSlug}") && !vars.siteSlug) return null;
  if (t.includes("{query}") && !vars.title) return null;

  return t
    .replace(/\{id\}/g, encodeURIComponent(vars.tmdbId || vars.imdbId || vars.siteId || ""))
    .replace(/\{tmdbId\}/g, encodeURIComponent(vars.tmdbId || ""))
    .replace(/\{imdbId\}/g, encodeURIComponent(vars.imdbId || ""))
    .replace(/\{siteId\}/g, encodeURIComponent(vars.siteId || ""))
    .replace(/\{siteSlug\}/g, encodeURIComponent(vars.siteSlug || ""))
    .replace(/\{query\}/g, encodeURIComponent(vars.title || ""))
    .replace(/\{season\}/g, encodeURIComponent(String(vars.season ?? 1)))
    .replace(/\{episode\}/g, encodeURIComponent(String(vars.episode ?? 1)));
}

function normalizeJsonStreams(payload, baseUrl, providerName) {
  const streams = [];
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.streams)
      ? payload.streams
      : Array.isArray(payload?.sources)
        ? payload.sources
        : Array.isArray(payload?.data?.sources)
          ? payload.data.sources
          : Array.isArray(payload?.data?.streams)
            ? payload.data.streams
            : payload?.url || payload?.file || payload?.hls
              ? [payload]
              : [];

  for (const item of rawList) {
    const streamUrl = item?.url || item?.file || item?.hls || item?.src;
    if (!streamUrl || !/^https?:\/\//i.test(streamUrl)) continue;

    const quality = item.quality || item.label || item.resolution || "Auto";
    const server = item.server || item.provider || new URL(baseUrl).hostname;
    const reqHeaders = {
      "User-Agent": USER_AGENT,
      Referer: `${baseUrl}/`,
      Origin: baseUrl,
      ...(item.headers || {}),
    };

    const stremioStream = {
      name: `${providerName} · ${quality}`,
      title: `${server}${item.lang ? ` · ${item.lang}` : ""}`,
      url: streamUrl,
      behaviorHints: {
        notWebReady: true,
        proxyHeaders: { request: reqHeaders },
      },
    };

    if (Array.isArray(item.subtitles) && item.subtitles.length > 0) {
      stremioStream.subtitles = item.subtitles
        .filter((s) => s?.url && /^https?:\/\//i.test(s.url))
        .map((s, idx) => ({
          id: s.id || `sub-${idx}`,
          url: s.url,
          lang: s.lang || s.language || s.label || "eng",
        }));
    }

    streams.push(stremioStream);
  }
  return streams;
}

function extractInlineStreams(html, baseUrl, providerName) {
  const found = new Set();
  const re = /https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mp4)(?:\?[^\s"'<>\\]*)?/gi;
  let match;
  while ((match = re.exec(html)) !== null) {
    found.add(match[0].replace(/\\u0026/g, "&"));
  }
  const host = new URL(baseUrl).hostname;
  return [...found].slice(0, 8).map((url, idx) => ({
    name: `${providerName} · Stream ${idx + 1}`,
    title: `${host} (${url.includes(".m3u8") ? "HLS" : "MP4"})`,
    url,
    behaviorHints: {
      notWebReady: true,
      proxyHeaders: {
        request: {
          "User-Agent": USER_AGENT,
          Referer: `${baseUrl}/`,
          Origin: baseUrl,
        },
      },
    },
  }));
}

function pickBestSearchMatch(results, { title, year, mediaType, tmdbId }) {
  const list = Array.isArray(results)
    ? results
    : Array.isArray(results?.results)
      ? results.results
      : Array.isArray(results?.data)
        ? results.data
        : [];
  if (list.length === 0) return null;

  const targetTitle = normalizeTitle(title);
  let best = null;
  let bestScore = -1;

  for (const item of list) {
    let score = 0;
    const itemTmdb = String(item.tmdb_id || item.tmdbId || "");
    if (tmdbId && itemTmdb === String(tmdbId)) score += 100;

    const itemTitle = normalizeTitle(item.title || item.name || "");
    if (targetTitle && itemTitle === targetTitle) score += 50;
    else if (targetTitle && itemTitle.includes(targetTitle)) score += 25;

    const itemYear = String(item.year || item.release_date || item.first_air_date || "").slice(0, 4);
    if (year && itemYear === String(year)) score += 20;

    const itemType = String(item.type || item.media_type || "").toLowerCase();
    if (
      (mediaType === "tv" && (itemType === "tv" || itemType === "series" || itemType === "show")) ||
      (mediaType === "movie" && (itemType === "movie" || itemType === "film"))
    ) {
      score += 10;
    }

    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }

  if (!best || bestScore < 20) return null;
  return {
    siteId: String(best.id || best._id || best.site_id || ""),
    siteSlug: String(best.slug || best.url_slug || best.id || ""),
  };
}

export class CinebyProvider {
  constructor({ id = "cineby", domainManager, db = null, tmdbProvider = null }) {
    this.id = id;
    this.domainManager = domainManager;
    this.db = db;
    this.tmdbProvider = tmdbProvider;
    this.cache = new Map();
  }

  get config() {
    return this.domainManager.getProviderConfig(this.id);
  }

  get enabled() {
    return Boolean(this.config?.enabled);
  }

  async #fetchWithTimeout(url, baseUrl, timeoutMs, extraHeaders = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "application/json, text/html;q=0.9, */*;q=0.8",
          Referer: `${baseUrl}/`,
          Origin: baseUrl,
          ...extraHeaders,
        },
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async #resolveIdentity(type, stremioId) {
    const parsed = parseStremioId(stremioId, type);
    if (!parsed) return null;

    const identity = {
      ...parsed,
      title: "",
      year: "",
      siteId: "",
      siteSlug: "",
      preferredEndpoint: "",
      preferredDomain: "",
    };

    // Check existing SQLite media-to-domain correlation first
    const binding =
      this.db?.getMediaBinding(this.id, identity.canonicalContentId) ||
      this.db?.findMediaBindingByExternalId(this.id, {
        tmdbId: identity.tmdbId,
        imdbId: identity.imdbId,
      });

    if (binding) {
      if (!identity.tmdbId && binding.tmdb_id) identity.tmdbId = binding.tmdb_id;
      if (!identity.imdbId && binding.imdb_id) identity.imdbId = binding.imdb_id;
      identity.title = binding.title || "";
      identity.year = binding.year || "";
      identity.siteId = binding.site_id || "";
      identity.siteSlug = binding.site_slug || "";
      identity.preferredEndpoint = binding.endpoint_profile || "";
      identity.preferredDomain = binding.domain || "";
    }

    // Resolve IMDb -> TMDB via TMDB catalog provider if enabled
    if (!identity.tmdbId && identity.imdbId && this.tmdbProvider?.enabled) {
      const hit = await this.tmdbProvider.findByImdbId(identity.imdbId, type).catch(() => null);
      if (hit) {
        identity.tmdbId = hit.tmdbId;
        identity.mediaType = hit.mediaType;
      }
    }

    // Enrich title + year from TMDB for Tier 2 search correlation if needed
    if (!identity.title && identity.tmdbId && this.tmdbProvider?.enabled) {
      const meta = await this.tmdbProvider
        .getMeta(`tmdb:${identity.mediaType}:${identity.tmdbId}`, type)
        .catch(() => null);
      if (meta) {
        identity.title = meta.name || "";
        identity.year = meta.releaseInfo || "";
      }
    }

    return identity;
  }

  async #searchMirrorForSlug(baseUrl, identity, cfg) {
    if (!identity.title) return null;
    const searchTemplates = Array.isArray(cfg.searchEndpoints) && cfg.searchEndpoints.length > 0
      ? cfg.searchEndpoints
      : DEFAULT_SEARCH_ENDPOINTS;
    const timeoutMs = cfg.timeoutMs || 6000;

    for (const tpl of searchTemplates) {
      const relPath = interpolateTemplate(tpl, identity);
      if (!relPath) continue;
      const targetUrl = relPath.startsWith("http")
        ? relPath
        : `${baseUrl}${relPath.startsWith("/") ? relPath : `/${relPath}`}`;
      try {
        const res = await this.#fetchWithTimeout(targetUrl, baseUrl, timeoutMs, cfg.headers);
        if (!res.ok) continue;
        const data = await res.json();
        const match = pickBestSearchMatch(data, identity);
        if (match && (match.siteId || match.siteSlug)) {
          return match;
        }
      } catch {
        // Try next search endpoint
      }
    }
    return null;
  }

  async #tryEndpoint(baseUrl, endpointTemplate, identity, cfg) {
    const relPath = interpolateTemplate(endpointTemplate, identity);
    if (!relPath) return [];
    const targetUrl = relPath.startsWith("http")
      ? relPath
      : `${baseUrl}${relPath.startsWith("/") ? relPath : `/${relPath}`}`;
    const timeoutMs = cfg.timeoutMs || 8000;
    const providerName = cfg.name || "Cineby";

    try {
      const res = await this.#fetchWithTimeout(targetUrl, baseUrl, timeoutMs, cfg.headers);
      if (!res.ok) return [];
      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      const body = await res.text();

      if (contentType.includes("application/json") || body.trim().startsWith("{") || body.trim().startsWith("[")) {
        try {
          return normalizeJsonStreams(JSON.parse(body), baseUrl, providerName);
        } catch {
          return extractInlineStreams(body, baseUrl, providerName);
        }
      }
      return extractInlineStreams(body, baseUrl, providerName);
    } catch {
      return [];
    }
  }

  async getStreams(type, stremioId) {
    if (!this.enabled) return [];

    const identity = await this.#resolveIdentity(type, stremioId);
    if (!identity || (!identity.tmdbId && !identity.imdbId && !identity.title)) {
      return [];
    }

    const cacheKey = `${identity.mediaType}:${identity.tmdbId || identity.imdbId}:${identity.season ?? 0}:${identity.episode ?? 0}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.streams;
    }

    const cfg = this.config || {};
    const configuredTemplates =
      identity.mediaType === "tv"
        ? cfg.tvEndpoints || (cfg.tvEndpoint ? [cfg.tvEndpoint] : DEFAULT_TV_ENDPOINTS)
        : cfg.movieEndpoints || (cfg.movieEndpoint ? [cfg.movieEndpoint] : DEFAULT_MOVIE_ENDPOINTS);

    // Put last-known-working endpoint profile first for fast resolution
    const orderedTemplates = [...new Set([
      ...(identity.preferredEndpoint ? [identity.preferredEndpoint] : []),
      ...configuredTemplates,
    ])];

    // Order healthy mirrors with preferredDomain first if it's still healthy
    const healthyMirrors = this.domainManager.getHealthyDomains(this.id);
    const orderedMirrors =
      identity.preferredDomain && healthyMirrors.includes(identity.preferredDomain)
        ? [identity.preferredDomain, ...healthyMirrors.filter((m) => m !== identity.preferredDomain)]
        : healthyMirrors;

    for (const mirror of orderedMirrors) {
      const baseUrl = mirror.replace(/\/+$/, "");

      // Tier 1: Direct canonical ID & cached slug endpoints
      for (const tpl of orderedTemplates) {
        const streams = await this.#tryEndpoint(baseUrl, tpl, identity, cfg);
        if (streams.length > 0) {
          this.db?.upsertMediaBinding({
            providerId: this.id,
            contentId: identity.canonicalContentId,
            mediaType: identity.mediaType,
            tmdbId: identity.tmdbId,
            imdbId: identity.imdbId,
            title: identity.title,
            year: identity.year,
            domain: baseUrl,
            siteId: identity.siteId,
            siteSlug: identity.siteSlug,
            endpointProfile: tpl,
          });
          this.cache.set(cacheKey, { streams, expiresAt: Date.now() + STREAM_CACHE_TTL_MS });
          return streams;
        }
      }

      // Tier 2: Dynamic title/year search to correlate site-specific slug/ID on this mirror
      const searchMatch = await this.#searchMirrorForSlug(baseUrl, identity, cfg);
      if (searchMatch) {
        identity.siteId = searchMatch.siteId || identity.siteId;
        identity.siteSlug = searchMatch.siteSlug || identity.siteSlug;
        for (const tpl of orderedTemplates) {
          if (!tpl.includes("{siteId}") && !tpl.includes("{siteSlug}")) continue;
          const streams = await this.#tryEndpoint(baseUrl, tpl, identity, cfg);
          if (streams.length > 0) {
            this.db?.upsertMediaBinding({
              providerId: this.id,
              contentId: identity.canonicalContentId,
              mediaType: identity.mediaType,
              tmdbId: identity.tmdbId,
              imdbId: identity.imdbId,
              title: identity.title,
              year: identity.year,
              domain: baseUrl,
              siteId: identity.siteId,
              siteSlug: identity.siteSlug,
              endpointProfile: tpl,
            });
            this.cache.set(cacheKey, { streams, expiresAt: Date.now() + STREAM_CACHE_TTL_MS });
            return streams;
          }
        }
      }
    }

    this.db?.markMediaBindingFailed(this.id, identity.canonicalContentId);
    return [];
  }

  async inspectCorrelation(type, stremioId) {
    const identity = await this.#resolveIdentity(type, stremioId);
    if (!identity) return null;
    const binding = this.db?.getMediaBinding(this.id, identity.canonicalContentId) || null;
    return {
      identity,
      activeDomain: this.domainManager.getActiveDomain(this.id),
      healthyDomains: this.domainManager.getHealthyDomains(this.id),
      binding,
    };
  }
}
