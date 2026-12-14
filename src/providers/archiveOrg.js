/**
 * Internet Archive (archive.org) Public Domain Provider.
 * Provides lawful, free public-domain feature films and classic TV catalogs,
 * metadata, and direct MP4 stream resolution using DomainManager for failover.
 */

const CACHE_TTL_MS = 5 * 60 * 1000;

export class ArchiveOrgProvider {
  constructor(domainManager) {
    this.id = "archive_org";
    this.domainManager = domainManager;
    this.cache = new Map();
  }

  get baseUrl() {
    return (this.domainManager.getActiveDomain(this.id) || "https://archive.org").replace(/\/+$/, "");
  }

  #getCached(key) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.value;
  }

  #setCached(key, value) {
    this.cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  async #fetchJson(url, timeoutMs = 10000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: { "User-Agent": "NuvioCompanion/0.1" },
      });
      if (!res.ok) throw new Error(`Archive.org HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async getCatalog({ type = "movie", search = "", skip = 0, limit = 30 } = {}) {
    const page = Math.floor(Number(skip) / limit) + 1;
    const cacheKey = `cat:${type}:${search}:${page}:${limit}`;
    const cached = this.#getCached(cacheKey);
    if (cached) return cached;

    const collection = type === "series" ? "classic_tv" : "feature_films";
    const baseQuery = `collection:(${collection}) AND mediatype:(movies) AND format:(MPEG4 OR h.264)`;
    const q = search
      ? `(${baseQuery}) AND (title:(${search}) OR description:(${search}))`
      : baseQuery;

    const params = new URLSearchParams({
      q,
      "fl[]": "identifier",
      rows: String(limit),
      page: String(page),
      output: "json",
      "sort[]": search ? "downloads desc" : "downloads desc",
    });
    // Add additional fields
    const fields = ["identifier", "title", "year", "description", "downloads", "subject"];
    const flParams = fields.map((f) => `fl[]=${encodeURIComponent(f)}`).join("&");
    const url = `${this.baseUrl}/advancedsearch.php?q=${encodeURIComponent(q)}&${flParams}&sort[]=${encodeURIComponent("downloads desc")}&rows=${limit}&page=${page}&output=json`;

    const data = await this.#fetchJson(url);
    const docs = data?.response?.docs || [];
    const metas = docs.map((doc) => this.#docToMetaPreview(doc, type));
    this.#setCached(cacheKey, metas);
    return metas;
  }

  #docToMetaPreview(doc, type = "movie") {
    const identifier = doc.identifier;
    const rawDesc = Array.isArray(doc.description) ? doc.description[0] : doc.description || "";
    const cleanDesc = String(rawDesc).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 400);
    const genres = Array.isArray(doc.subject)
      ? doc.subject.slice(0, 4).map(String)
      : doc.subject
        ? [String(doc.subject)]
        : ["Public Domain"];

    return {
      id: `ia:${identifier}`,
      type,
      name: doc.title || identifier,
      poster: `${this.baseUrl}/services/img/${encodeURIComponent(identifier)}`,
      posterShape: "poster",
      releaseInfo: doc.year ? String(doc.year) : undefined,
      description: cleanDesc,
      genres,
    };
  }

  async getMeta(stremioId, type = "movie") {
    const identifier = stremioId.replace(/^ia:/, "");
    const cacheKey = `meta:${identifier}`;
    const cached = this.#getCached(cacheKey);
    if (cached) return cached;

    const data = await this.#fetchJson(`${this.baseUrl}/metadata/${encodeURIComponent(identifier)}`);
    const md = data?.metadata || {};
    const rawDesc = Array.isArray(md.description) ? md.description[0] : md.description || "";
    const cleanDesc = String(rawDesc).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const genres = Array.isArray(md.subject)
      ? md.subject.slice(0, 6).map(String)
      : md.subject
        ? [String(md.subject)]
        : ["Public Domain"];

    const meta = {
      id: `ia:${identifier}`,
      type,
      name: Array.isArray(md.title) ? md.title[0] : md.title || identifier,
      poster: `${this.baseUrl}/services/img/${encodeURIComponent(identifier)}`,
      background: `${this.baseUrl}/services/img/${encodeURIComponent(identifier)}`,
      releaseInfo: md.year ? String(md.year) : undefined,
      runtime: md.runtime ? String(md.runtime) : undefined,
      description: cleanDesc,
      genres,
      director: md.director ? (Array.isArray(md.director) ? md.director : [String(md.director)]) : undefined,
    };

    this.#setCached(cacheKey, meta);
    return meta;
  }

  async getStreams(stremioId) {
    const identifier = stremioId.replace(/^ia:/, "");
    const cacheKey = `streams:${identifier}`;
    const cached = this.#getCached(cacheKey);
    if (cached) return cached;

    const data = await this.#fetchJson(`${this.baseUrl}/metadata/${encodeURIComponent(identifier)}`);
    const files = Array.isArray(data?.files) ? data.files : [];

    const mp4Files = files
      .filter((f) => {
        const name = String(f.name || "").toLowerCase();
        const fmt = String(f.format || "").toLowerCase();
        return (
          (name.endsWith(".mp4") || fmt.includes("mpeg4") || fmt.includes("h.264")) &&
          !name.includes(".thumbs") &&
          !name.endsWith(".ia.mp4.torrent")
        );
      })
      .sort((a, b) => {
        const ha = Number(a.height) || 0;
        const hb = Number(b.height) || 0;
        if (hb !== ha) return hb - ha;
        return (Number(b.size) || 0) - (Number(a.size) || 0);
      });

    const streams = mp4Files.slice(0, 6).map((f) => {
      const height = f.height ? `${f.height}p` : "SD";
      const sizeMb = f.size ? `${Math.round(Number(f.size) / (1024 * 1024))} MB` : "";
      const encodedName = f.name
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      return {
        name: `Public Domain\n${height}`,
        title: `Internet Archive · ${f.format || "MP4"}${sizeMb ? ` · ${sizeMb}` : ""}\n${f.name}`,
        url: `${this.baseUrl}/download/${encodeURIComponent(identifier)}/${encodedName}`,
        behaviorHints: {
          notWebReady: false,
          bingeGroup: `ia-${identifier}`,
        },
      };
    });

    this.#setCached(cacheKey, streams);
    return streams;
  }
}
