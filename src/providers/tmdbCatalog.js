/**
 * TMDB Catalog & Upcoming Release Calendar Provider.
 * Set TMDB_API_KEY or TMDB_READ_TOKEN to enable discovery shelves,
 * studio/network/genre filters, search, and upcoming release calendars.
 */

const TMDB_BASE = "https://api.themoviedb.org/3";
const TMDB_IMG = "https://image.tmdb.org/t/p";
const CACHE_TTL_MS = 10 * 60 * 1000;

export const CATALOG_STUDIOS = {
  Disney: 2,
  "20th Century Studios": 127928,
  "Sony Pictures": 34,
  "Warner Bros. Pictures": 174,
  Universal: 33,
  Paramount: 4,
  Pixar: 3,
  DreamWorks: 521,
  "Marvel Studios": 420,
  DC: 9993,
  A24: 41077,
};

export const CATALOG_NETWORKS = {
  "Apple TV+": 2552,
  Netflix: 213,
  HBO: 49,
  "Paramount+": 4330,
  "Disney+": 2739,
  "Prime Video": 1024,
  Hulu: 453,
  Peacock: 3353,
  AMC: 174,
  Showtime: 67,
  Starz: 318,
  Hallmark: 384,
  "Hallmark Mystery": "hallmark_mystery",
};

export const MOVIE_GENRES = {
  Action: 28,
  Adventure: 12,
  Animation: 16,
  Comedy: 35,
  Crime: 80,
  Documentary: 99,
  Drama: 18,
  Fantasy: 14,
  Horror: 27,
  Mystery: 9648,
  Romance: 10749,
  "Sci-Fi": 878,
  Thriller: 53,
};

export const TV_GENRES = {
  "Action & Adventure": 10759,
  Animation: 16,
  Comedy: 35,
  Crime: 80,
  Documentary: 99,
  Drama: 18,
  Mystery: 9648,
  "Sci-Fi & Fantasy": 10765,
};

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function resolveCatalogId(map, rawName) {
  if (!rawName) return null;
  if (map[rawName]) return map[rawName];
  const trimmed = String(rawName).trim();
  if (map[trimmed]) return map[trimmed];
  const lower = trimmed.toLowerCase();
  for (const [key, id] of Object.entries(map)) {
    const kLower = key.toLowerCase();
    if (kLower === lower || kLower.replace(/\+$/, "") === lower.replace(/\+$/, "")) {
      return id;
    }
  }
  return null;
}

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

  #mapCatalogItem(item, mediaType) {
    const fullDate = item.release_date || item.first_air_date || "";
    const isUnreleased = Boolean(fullDate && fullDate > todayIso());
    return {
      id: `tmdb:${mediaType}:${item.id}`,
      type: mediaType === "tv" ? "series" : "movie",
      name: item.title || item.name || "Untitled",
      poster: item.poster_path ? `${TMDB_IMG}/w500${item.poster_path}` : undefined,
      background: item.backdrop_path ? `${TMDB_IMG}/w1280${item.backdrop_path}` : undefined,
      posterShape: "poster",
      releaseInfo: fullDate.slice(0, 4) || undefined,
      releaseDate: fullDate || undefined,
      isUnreleased,
      imdbRating: item.vote_average ? Number(item.vote_average).toFixed(1) : undefined,
      voteCount: typeof item.vote_count === "number" ? item.vote_count : undefined,
      genreIds: Array.isArray(item.genre_ids) ? item.genre_ids : undefined,
      description: item.overview || "",
    };
  }

  async getCatalog({
    type = "movie",
    category = "popular",
    search = "",
    genre = "",
    genres = [],
    studioId = "",
    networkId = "",
    studio = "",
    network = "",
    sortBy = "popularity.desc",
    minRating = 0,
    minVotes = 0,
    skip = 0,
  } = {}) {
    if (!this.enabled) return [];
    const mediaType = type === "series" ? "tv" : "movie";
    const page = Math.floor(Number(skip) / 20) + 1;

    const filterExtras = {};
    if (Number(minRating) > 0) filterExtras["vote_average.gte"] = Number(minRating);
    if (Number(minVotes) > 0) {
      filterExtras["vote_count.gte"] = Number(minVotes);
    } else if (sortBy === "vote_average.desc") {
      // Avoid 1-vote obscure entries dominating Top Rated
      filterExtras["vote_count.gte"] = 200;
    }

    // Resolve multi-genre AND filter (e.g. ["Action", "Sci-Fi"] -> "28,878")
    const genreList = Array.isArray(genres)
      ? genres.filter((g) => g && g !== "All")
      : String(genres || "")
          .split(",")
          .map((s) => s.trim())
          .filter((g) => g && g !== "All");
    const genreMap = mediaType === "tv" ? TV_GENRES : MOVIE_GENRES;
    const resolvedGenreIds = genreList
      .map((g) => genreMap[g] || MOVIE_GENRES[g] || TV_GENRES[g] || (/^\d+$/.test(g) ? g : null))
      .filter(Boolean);
    if (resolvedGenreIds.length > 0) {
      filterExtras.with_genres = resolvedGenreIds.join(",");
    }

    const effectiveSort =
      sortBy === "newest"
        ? mediaType === "tv" ? "first_air_date.desc" : "primary_release_date.desc"
        : sortBy || "popularity.desc";

    const resolvedStudioId = studioId || resolveCatalogId(CATALOG_STUDIOS, studio || (category === "studio" ? genre : ""));
    const resolvedNetworkId = networkId || resolveCatalogId(CATALOG_NETWORKS, network || (category === "network" ? genre : ""));

    let data;
    if (search) {
      data = await this.#fetch(`/search/${mediaType}`, { query: search, page });
    } else if (resolvedStudioId) {
      data = await this.#fetch("/discover/movie", {
        with_companies: resolvedStudioId,
        sort_by: effectiveSort,
        ...filterExtras,
        page,
      });
      return (data.results || []).map((item) => this.#mapCatalogItem(item, "movie"));
    } else if (resolvedNetworkId) {
      const id = resolvedNetworkId;
      if (id === "hallmark_mystery") {
        // Hallmark Movies & Mysteries (now Hallmark Mystery): mystery/crime films from Hallmark + key Hallmark mystery studios
        const hmGenres = filterExtras.with_genres ? `9648,${filterExtras.with_genres}` : "9648|80";
        data = await this.#fetch("/discover/movie", {
          with_companies: "53015|4056|6435|6438|6345",
          sort_by: effectiveSort === "first_air_date.desc" ? "primary_release_date.desc" : effectiveSort,
          ...filterExtras,
          with_genres: hmGenres,
          page,
        });
        return (data.results || []).map((item) => this.#mapCatalogItem(item, "movie"));
      }
      if (id === 384) {
        // Hallmark Channel: blend Hallmark movies (749+) and Hallmark TV series
        const [hmMovies, hmTv] = await Promise.all([
          this.#fetch("/discover/movie", {
            with_companies: "53015|4056|6435",
            sort_by: effectiveSort === "first_air_date.desc" ? "primary_release_date.desc" : effectiveSort,
            ...filterExtras,
            page,
          }).catch(() => ({ results: [] })),
          this.#fetch("/discover/tv", {
            with_networks: 384,
            sort_by: effectiveSort,
            ...filterExtras,
            page,
          }).catch(() => ({ results: [] })),
        ]);
        const mappedMovies = (hmMovies.results || []).slice(0, 14).map((m) => this.#mapCatalogItem(m, "movie"));
        const mappedTv = (hmTv.results || []).slice(0, 10).map((t) => this.#mapCatalogItem(t, "tv"));
        return [...mappedMovies, ...mappedTv];
      }
      data = await this.#fetch("/discover/tv", {
        with_networks: id,
        sort_by: effectiveSort,
        ...filterExtras,
        page,
      });
      return (data.results || []).map((item) => this.#mapCatalogItem(item, "tv"));
    } else if (genre || resolvedGenreIds.length > 0 || category === "discover") {
      const singleGenreId = genre && genre !== "All" ? (genreMap[genre] || genre) : "";
      const withGenres = filterExtras.with_genres || singleGenreId || undefined;
      data = await this.#fetch(`/discover/${mediaType}`, {
        sort_by: effectiveSort,
        ...filterExtras,
        ...(withGenres ? { with_genres: withGenres } : {}),
        page,
      });
    } else if (category === "upcoming") {
      if (mediaType === "movie") {
        data = await this.#fetch("/discover/movie", {
          "primary_release_date.gte": todayIso(),
          sort_by: "popularity.desc",
          page,
        });
      } else {
        data = await this.#fetch("/discover/tv", {
          "first_air_date.gte": todayIso(),
          sort_by: "popularity.desc",
          page,
        });
      }
    } else if (category === "trending_all") {
      data = await this.#fetch("/trending/all/week", { page });
      return (data.results || [])
        .filter((item) => item.media_type === "movie" || item.media_type === "tv")
        .map((item) => this.#mapCatalogItem(item, item.media_type));
    } else if (category === "trending") {
      data = await this.#fetch(`/trending/${mediaType}/week`, { page });
    } else {
      data = await this.#fetch(`/${mediaType}/popular`, { page });
    }

    return (data.results || []).map((item) => this.#mapCatalogItem(item, mediaType));
  }

  async getMeta(stremioId, type = "movie") {
    if (!this.enabled) return null;
    const parts = stremioId.split(":");
    const mediaType = parts[1] === "tv" || type === "series" ? "tv" : "movie";
    const tmdbId = parts[2] || parts[1];
    const data = await this.#fetch(`/${mediaType}/${tmdbId}`, {
      append_to_response: "credits,content_ratings,release_dates,recommendations",
    });

    let certification = "";
    if (mediaType === "tv") {
      const us = (data.content_ratings?.results || []).find((r) => r.iso_3166_1 === "US");
      certification = us?.rating || data.content_ratings?.results?.[0]?.rating || "";
    } else {
      const us = (data.release_dates?.results || []).find((r) => r.iso_3166_1 === "US");
      const rel = (us?.release_dates || []).find((r) => r.certification);
      certification = rel?.certification || "";
    }

    const runtimeMin = data.runtime || data.episode_run_time?.[0] || 0;
    const cast = (data.credits?.cast || []).slice(0, 12).map((c) => ({
      id: c.id,
      name: c.name || "",
      character: c.character || "",
      profile: c.profile_path ? `${TMDB_IMG}/w185${c.profile_path}` : undefined,
    }));

    const director =
      mediaType === "tv"
        ? (data.created_by || []).map((c) => c.name).slice(0, 2).join(", ")
        : (data.credits?.crew || [])
            .filter((c) => c.job === "Director")
            .map((c) => c.name)
            .slice(0, 2)
            .join(", ");

    const recommendations = (data.recommendations?.results || [])
      .slice(0, 12)
      .map((item) => this.#mapCatalogItem(item, item.media_type === "tv" ? "tv" : mediaType));

    const fullDate = data.release_date || data.first_air_date || "";
    const isUnreleased = Boolean(fullDate && fullDate > todayIso());

    return {
      id: `tmdb:${mediaType}:${data.id}`,
      type: mediaType === "tv" ? "series" : "movie",
      name: data.title || data.name,
      tagline: data.tagline || undefined,
      certification: certification || undefined,
      director: director || undefined,
      poster: data.poster_path ? `${TMDB_IMG}/w500${data.poster_path}` : undefined,
      background: data.backdrop_path ? `${TMDB_IMG}/w1280${data.backdrop_path}` : undefined,
      releaseInfo: fullDate.slice(0, 4) || undefined,
      releaseDate: fullDate || undefined,
      isUnreleased,
      runtime: runtimeMin ? `${runtimeMin} min` : undefined,
      imdbRating: data.vote_average ? Number(data.vote_average).toFixed(1) : undefined,
      description: data.overview || "",
      genres: (data.genres || []).map((g) => g.name),
      cast,
      recommendations,
      seasons: Array.isArray(data.seasons)
        ? data.seasons
            .filter((s) => s.season_number > 0)
            .map((s) => ({
              seasonNumber: s.season_number,
              name: s.name || `Season ${s.season_number}`,
              episodeCount: s.episode_count || 0,
              poster: s.poster_path ? `${TMDB_IMG}/w500${s.poster_path}` : undefined,
            }))
        : [],
    };
  }

  async getSeasonEpisodes(tmdbId, seasonNumber = 1) {
    if (!this.enabled) return [];
    const data = await this.#fetch(`/tv/${encodeURIComponent(tmdbId)}/season/${Number(seasonNumber)}`);
    const today = todayIso();
    return (data.episodes || []).map((ep) => ({
      season: ep.season_number,
      episode: ep.episode_number,
      title: ep.name || `Episode ${ep.episode_number}`,
      overview: ep.overview || "",
      still: ep.still_path ? `${TMDB_IMG}/w780${ep.still_path}` : undefined,
      airDate: ep.air_date || "",
      isUnreleased: Boolean(ep.air_date && ep.air_date > today),
      runtime: ep.runtime || 0,
      rating: ep.vote_average ? Number(ep.vote_average).toFixed(1) : undefined,
    }));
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

  /**
   * Builds a personalized upcoming release calendar from tracked shows & movies:
   * - For tracked TV series: checks next_episode_to_air.
   * - For tracked movies: checks belongs_to_collection for future sequel releases.
   */
  async getUpcomingCalendar(trackedRows = []) {
    if (!this.enabled) return [];
    const today = todayIso();
    const seen = new Set();
    const events = [];

    for (const row of trackedRows) {
      const contentId = String(row.content_id || "");
      if (!contentId || seen.has(contentId)) continue;
      seen.add(contentId);

      let mediaType = row.content_type === "series" || row.season > 0 ? "tv" : "movie";
      let tmdbId = "";
      if (contentId.startsWith("tmdb:")) {
        const parts = contentId.split(":");
        tmdbId = parts[2] || parts[1] || "";
        if (parts[1] === "tv" || parts[1] === "series") mediaType = "tv";
      } else if (contentId.startsWith("tt")) {
        const hit = await this.findByImdbId(contentId, mediaType === "tv" ? "series" : "movie").catch(() => null);
        if (hit) {
          tmdbId = hit.tmdbId;
          mediaType = hit.mediaType;
        }
      }
      if (!tmdbId) continue;

      try {
        if (mediaType === "tv") {
          const tv = await this.#fetch(`/tv/${tmdbId}`);
          const nextEp = tv.next_episode_to_air;
          if (nextEp?.air_date && nextEp.air_date >= today) {
            events.push({
              contentId: `tmdb:tv:${tmdbId}`,
              type: "series",
              title: tv.name || row.title,
              poster: tv.poster_path ? `${TMDB_IMG}/w500${tv.poster_path}` : row.poster || "",
              releaseDate: nextEp.air_date,
              season: nextEp.season_number,
              episode: nextEp.episode_number,
              episodeTitle: nextEp.name || "",
              label: `S${String(nextEp.season_number).padStart(2, "0")}E${String(nextEp.episode_number).padStart(2, "0")} · ${nextEp.name || "New Episode"}`,
            });
          }
        } else {
          const movie = await this.#fetch(`/movie/${tmdbId}`);
          if (movie.belongs_to_collection?.id) {
            const col = await this.#fetch(`/collection/${movie.belongs_to_collection.id}`);
            for (const part of col.parts || []) {
              if (part.release_date && part.release_date >= today) {
                events.push({
                  contentId: `tmdb:movie:${part.id}`,
                  type: "movie",
                  title: part.title,
                  poster: part.poster_path ? `${TMDB_IMG}/w500${part.poster_path}` : "",
                  releaseDate: part.release_date,
                  label: `Upcoming Sequel (${movie.belongs_to_collection.name})`,
                });
              }
            }
          }
        }
      } catch {
        // Skip individual TMDB lookup errors cleanly
      }
    }

    return events.sort((a, b) => a.releaseDate.localeCompare(b.releaseDate));
  }

  /**
   * Checks tracked TV series for newly-aired episodes that are newer than the user's
   * latest watched episode so weekly/returning shows automatically pop into "Next Up".
   */
  async getNewlyAiredNextUp(trackedRows = []) {
    if (!this.enabled) return [];
    const today = todayIso();
    // Group highest watched (season, episode) per series content_id
    const bySeries = new Map();
    for (const row of trackedRows) {
      const cid = String(row.content_id || "");
      const isTv = row.content_type === "series" || row.season > 0 || cid.startsWith("tmdb:tv:");
      if (!cid || !isTv) continue;
      const cur = bySeries.get(cid);
      const isHigher =
        !cur ||
        row.season > cur.season ||
        (row.season === cur.season && row.episode > cur.episode);
      if (isHigher) bySeries.set(cid, row);
    }

    const candidates = [...bySeries.values()].slice(0, 20);
    const results = await Promise.all(
      candidates.map(async (row) => {
        try {
          const cid = String(row.content_id);
          let tmdbId = "";
          if (cid.startsWith("tmdb:")) {
            const parts = cid.split(":");
            tmdbId = parts[2] || parts[1] || "";
          }
          if (!tmdbId) return null;
          const tv = await this.#fetch(`/tv/${tmdbId}`);
          const last = tv.last_episode_to_air;
          if (!last || !last.air_date || last.air_date > today) return null;

          // If user hasn't watched this latest aired episode yet (or completed an earlier one), surface it!
          const userDoneCurrent = Boolean(row.completed);
          const isNewerThanUser =
            last.season_number > row.season ||
            (last.season_number === row.season && last.episode_number > row.episode);
          if (!isNewerThanUser || !userDoneCurrent) return null;

          // Next episode to watch is either (row.season, row.episode + 1) if same season, or last_episode_to_air
          const nextSeason = last.season_number > row.season ? last.season_number : row.season;
          const nextEpisode = last.season_number > row.season ? 1 : row.episode + 1;
          return {
            content_id: cid,
            content_type: "series",
            title: tv.name || row.title || cid,
            poster: tv.backdrop_path
              ? `${TMDB_IMG}/w780${tv.backdrop_path}`
              : tv.poster_path
                ? `${TMDB_IMG}/w500${tv.poster_path}`
                : row.poster || "",
            season: nextSeason,
            episode: nextEpisode,
            episode_title: nextSeason === last.season_number && nextEpisode === last.episode_number ? (last.name || "") : "",
            position_sec: 0,
            duration_sec: 0,
            completed: 0,
            device_name: "New Episode",
            updated_at: Date.parse(last.air_date) || Date.now(),
          };
        } catch {
          return null;
        }
      })
    );

    return results.filter(Boolean);
  }
}
