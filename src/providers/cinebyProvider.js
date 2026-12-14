/**
 * Cineby-compatible domain-rotating stream provider for Nuvio Companion.
 *
 * Resolves movies and TV episodes against the fastest healthy mirror tracked
 * by DomainManager (with automatic redirect-following discovery and parked-domain
 * rejection). Endpoint templates and mirror domains can be updated live in
 * providers.json or via PUT /api/providers/cineby/domains without rebuilding tvOS.
 */

const STREAM_CACHE_TTL_MS = 5 * 60 * 1000;
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function parseStremioId(rawId, type = "movie") {
  const clean = decodeURIComponent(String(rawId || "")).trim();
  const parts = clean.split(":");

  if (parts[0] === "tmdb") {
    if (parts[1] === "movie" || parts[1] === "tv" || parts[1] === "series") {
      const mediaType = parts[1] === "movie" ? "movie" : "tv";
      return {
        source: "tmdb",
        mediaType,
        tmdbId: parts[2] || "",
        season: parts[3] ? Number(parts[3]) : null,
        episode: parts[4] ? Number(parts[4]) : null,
      };
    }
    return {
      source: "tmdb",
      mediaType: type === "series" ? "tv" : "movie",
      tmdbId: parts[1] || "",
      season: parts[2] ? Number(parts[2]) : null,
      episode: parts[3] ? Number(parts[3]) : null,
    };
  }

  if (parts[0].startsWith("tt")) {
    return {
      source: "imdb",
      mediaType: type === "series" || parts.length >= 3 ? "tv" : "movie",
      imdbId: parts[0],
      season: parts[1] ? Number(parts[1]) : null,
      episode: parts[2] ? Number(parts[2]) : null,
    };
  }

  return null;
}

function interpolateTemplate(template, vars) {
  return String(template || "")
    .replace(/\{id\}/g, encodeURIComponent(vars.tmdbId || vars.imdbId || ""))
    .replace(/\{tmdbId\}/g, encodeURIComponent(vars.tmdbId || ""))
    .replace(/\{imdbId\}/g, encodeURIComponent(vars.imdbId || ""))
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

export class CinebyProvider {
  constructor({ id = "cineby", domainManager, tmdbProvider = null }) {
    this.id = id;
    this.domainManager = domainManager;
    this.tmdbProvider = tmdbProvider;
    this.cache = new Map();
  }

  get config() {
    return this.domainManager.getProviderConfig(this.id);
  }

  get enabled() {
    return Boolean(this.config?.enabled);
  }

  async getStreams(type, stremioId) {
    if (!this.enabled) return [];

    const parsed = parseStremioId(stremioId, type);
    if (!parsed) return [];

    let resolved = { ...parsed };
    if (!resolved.tmdbId && resolved.imdbId && this.tmdbProvider?.enabled) {
      const hit = await this.tmdbProvider.findByImdbId(resolved.imdbId, type).catch(() => null);
      if (hit) {
        resolved.tmdbId = hit.tmdbId;
        resolved.mediaType = hit.mediaType;
      }
    }

    if (!resolved.tmdbId && !resolved.imdbId) return [];

    const cacheKey = `${resolved.mediaType}:${resolved.tmdbId || resolved.imdbId}:${resolved.season ?? 0}:${resolved.episode ?? 0}`;
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.streams;
    }

    const cfg = this.config || {};
    const providerName = cfg.name || "Cineby";
    const movieTemplate = cfg.movieEndpoint || "/api/sources/movie/{id}";
    const tvTemplate = cfg.tvEndpoint || "/api/sources/tv/{id}/{season}/{episode}";
    const endpointPath = interpolateTemplate(
      resolved.mediaType === "tv" ? tvTemplate : movieTemplate,
      resolved
    );
    const timeoutMs = cfg.timeoutMs || 8000;
    const mirrors = this.domainManager.getHealthyDomains(this.id);

    for (const mirror of mirrors) {
      const baseUrl = mirror.replace(/\/+$/, "");
      const targetUrl = endpointPath.startsWith("http")
        ? endpointPath
        : `${baseUrl}${endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`}`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(targetUrl, {
          method: "GET",
          redirect: "follow",
          signal: controller.signal,
          headers: {
            "User-Agent": USER_AGENT,
            Accept: "application/json, text/html;q=0.9, */*;q=0.8",
            Referer: `${baseUrl}/`,
            Origin: baseUrl,
            ...(cfg.headers || {}),
          },
        });
        if (!res.ok) continue;

        const contentType = (res.headers.get("content-type") || "").toLowerCase();
        const body = await res.text();
        let streams = [];

        if (contentType.includes("application/json") || body.trim().startsWith("{") || body.trim().startsWith("[")) {
          try {
            const json = JSON.parse(body);
            streams = normalizeJsonStreams(json, baseUrl, providerName);
          } catch {
            streams = extractInlineStreams(body, baseUrl, providerName);
          }
        } else {
          streams = extractInlineStreams(body, baseUrl, providerName);
        }

        if (streams.length > 0) {
          this.cache.set(cacheKey, { streams, expiresAt: Date.now() + STREAM_CACHE_TTL_MS });
          return streams;
        }
      } catch {
        // Mirror failed; fail over to next healthy mirror.
      } finally {
        clearTimeout(timer);
      }
    }

    return [];
  }
}
