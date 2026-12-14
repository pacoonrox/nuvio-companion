/**
 * Optional standalone Seerr-style TMDB Catalog provider.
 * Completely independent of any *arr or Seerr instance — just set TMDB_API_KEY
 * (or TMDB_READ_TOKEN) to browse popular/trending movies & TV shows.
 */

const TMDB_BASE = "https://api.themoviedb.org/3";
const TMDB_IMG = "https://image.tmdb.org/t/p";
const CACHE_TTL_MS = 10 * 60 * 1000;

export class TmdbCatalogProvider {
  constructor({ apiKey = "", readToken = "" } = {}) {
    this.apiKey = apiKey;
    this.readToken = readToken;
    this.cache = new Map();
  }

  get enabled() {
    return Boolean(this.apiKey || this.readToken);
  }

  async #fetch(endpoint, params = {}) {
    const url = new URL(`${TMDB_BASE}${endpoint}`);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
    const headers = { Accept: "application/json" };
    if (this.readToken) {
      headers.Authorization = `Bearer ${this.readToken}`;
    } else if (this.apiKey) {
      url.searchParams.set("api_key", this.apiKey);
    }

    const cacheKey = url.toString();
    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) return cached.value;

    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`);
    const data = await res.json();
    this.cache.set(cacheKey, { value: data, expiresAt: Date.now() + CACHE_TTL_MS });
    return data;
  }

  async getCatalog({ type = "movie", category = "popular", search = "", skip = 0 } = {}) {
    if (!this.enabled) return [];
    const mediaType = type === "series" ? "tv" : "movie";
    const page = Math.floor(Number(skip) / 20) + 1;

    const data = search
      ? await this.#fetch(`/search/${mediaType}`, { query: search, page })
      : category === "trending"
        ? await this.#fetch(`/trending/${mediaType}/week`, { page })
        : await this.#fetch(`/${mediaType}/popular`, { page });

    return (data.results || []).map((item) => ({
      id: `tmdb:${mediaType}:${item.id}`,
      type,
      name: item.title || item.name || "Untitled",
      poster: item.poster_path ? `${TMDB_IMG}/w500${item.poster_path}` : undefined,
      background: item.backdrop_path ? `${TMDB_IMG}/w1280${item.backdrop_path}` : undefined,
      posterShape: "poster",
      releaseInfo: (item.release_date || item.first_air_date || "").slice(0, 4) || undefined,
      imdbRating: item.vote_average ? Number(item.vote_average).toFixed(1) : undefined,
      description: item.overview || "",
    }));
  }

  async getMeta(stremioId, type = "movie") {
    if (!this.enabled) return null;
    const parts = stremioId.split(":");
    const mediaType = parts[1] === "tv" || type === "series" ? "tv" : "movie";
    const tmdbId = parts[2] || parts[1];
    const data = await this.#fetch(`/${mediaType}/${tmdbId}`);

    return {
      id: `tmdb:${mediaType}:${data.id}`,
      type: mediaType === "tv" ? "series" : "movie",
      name: data.title || data.name,
      poster: data.poster_path ? `${TMDB_IMG}/w500${data.poster_path}` : undefined,
      background: data.backdrop_path ? `${TMDB_IMG}/w1280${data.backdrop_path}` : undefined,
      releaseInfo: (data.release_date || data.first_air_date || "").slice(0, 4) || undefined,
      runtime: data.runtime ? `${data.runtime} min` : undefined,
      imdbRating: data.vote_average ? Number(data.vote_average).toFixed(1) : undefined,
      description: data.overview || "",
      genres: (data.genres || []).map((g) => g.name),
    };
  }

  async findByImdbId(imdbId, type = "movie") {
    if (!this.enabled || !imdbId) return null;
    const data = await this.#fetch(`/find/${encodeURIComponent(imdbId)}`, {
      external_source: "imdb_id",
    });
    if (type === "series") {
      const hit = data.tv_results?.[0] || data.movie_results?.[0];
      return hit ? { mediaType: data.tv_results?.[0] ? "tv" : "movie", tmdbId: String(hit.id) } : null;
    }
    const hit = data.movie_results?.[0] || data.tv_results?.[0];
    return hit ? { mediaType: data.movie_results?.[0] ? "movie" : "tv", tmdbId: String(hit.id) } : null;
  }
}
