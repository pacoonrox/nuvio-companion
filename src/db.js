import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export class CompanionDB {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.#migrate();
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS watch_progress (
        profile_id TEXT NOT NULL DEFAULT 'default',
        content_id TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'movie',
        title TEXT NOT NULL DEFAULT '',
        poster TEXT DEFAULT '',
        season INTEGER NOT NULL DEFAULT 0,
        episode INTEGER NOT NULL DEFAULT 0,
        episode_title TEXT DEFAULT '',
        position_sec REAL NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        device_name TEXT DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (profile_id, content_id, season, episode)
      );

      CREATE INDEX IF NOT EXISTS idx_watch_progress_updated
        ON watch_progress(profile_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS watch_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        profile_id TEXT NOT NULL DEFAULT 'default',
        content_id TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'movie',
        title TEXT NOT NULL DEFAULT '',
        season INTEGER NOT NULL DEFAULT 0,
        episode INTEGER NOT NULL DEFAULT 0,
        episode_title TEXT DEFAULT '',
        position_sec REAL NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        device_name TEXT DEFAULT '',
        watched_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS active_playback_sessions (
        session_id TEXT PRIMARY KEY,
        profile_id TEXT NOT NULL DEFAULT 'default',
        content_id TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'movie',
        title TEXT NOT NULL DEFAULT '',
        poster TEXT DEFAULT '',
        season INTEGER NOT NULL DEFAULT 0,
        episode INTEGER NOT NULL DEFAULT 0,
        episode_title TEXT DEFAULT '',
        position_sec REAL NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'playing',
        device_name TEXT DEFAULT '',
        started_at INTEGER NOT NULL,
        last_heartbeat_at INTEGER NOT NULL,
        last_history_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS provider_domain_health (
        provider_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        healthy INTEGER NOT NULL DEFAULT 0,
        status_code INTEGER DEFAULT NULL,
        latency_ms INTEGER DEFAULT NULL,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_error TEXT DEFAULT '',
        last_checked_at INTEGER NOT NULL,
        PRIMARY KEY (provider_id, domain)
      );

      CREATE TABLE IF NOT EXISTS media_domain_bindings (
        provider_id TEXT NOT NULL,
        content_id TEXT NOT NULL,
        media_type TEXT NOT NULL DEFAULT 'movie',
        tmdb_id TEXT DEFAULT '',
        imdb_id TEXT DEFAULT '',
        title TEXT DEFAULT '',
        year TEXT DEFAULT '',
        domain TEXT NOT NULL DEFAULT '',
        site_id TEXT DEFAULT '',
        site_slug TEXT DEFAULT '',
        endpoint_profile TEXT DEFAULT '',
        fail_count INTEGER NOT NULL DEFAULT 0,
        last_verified_at INTEGER NOT NULL,
        PRIMARY KEY (provider_id, content_id)
      );

      CREATE INDEX IF NOT EXISTS idx_media_bindings_tmdb
        ON media_domain_bindings(provider_id, tmdb_id);

      CREATE INDEX IF NOT EXISTS idx_media_bindings_imdb
        ON media_domain_bindings(provider_id, imdb_id);

      CREATE TABLE IF NOT EXISTS favorites (
        profile_id TEXT NOT NULL DEFAULT 'default',
        content_id TEXT NOT NULL,
        content_type TEXT NOT NULL DEFAULT 'movie',
        title TEXT NOT NULL DEFAULT '',
        poster TEXT DEFAULT '',
        background TEXT DEFAULT '',
        release_info TEXT DEFAULT '',
        imdb_rating TEXT DEFAULT '',
        added_at INTEGER NOT NULL,
        PRIMARY KEY (profile_id, content_id)
      );

      CREATE INDEX IF NOT EXISTS idx_favorites_added
        ON favorites(profile_id, added_at DESC);

      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avatar_color TEXT NOT NULL DEFAULT 'blue',
        created_at INTEGER NOT NULL
      );
    `);

    // Ensure at least one default profile exists (preserves all existing "default" history/favorites)
    const profileCount = this.db.prepare(`SELECT COUNT(*) AS cnt FROM profiles`).get()?.cnt || 0;
    if (profileCount === 0) {
      this.db
        .prepare(`INSERT INTO profiles (id, name, avatar_color, created_at) VALUES (?, ?, ?, ?)`)
        .run("default", "Primary", "blue", Date.now());
    }

    // Safe additive column migrations for existing databases
    for (const alter of [
      "ALTER TABLE watch_progress ADD COLUMN episode_title TEXT DEFAULT ''",
      "ALTER TABLE watch_history ADD COLUMN episode_title TEXT DEFAULT ''",
      "ALTER TABLE profiles ADD COLUMN avatar_url TEXT DEFAULT ''",
    ]) {
      try {
        this.db.exec(alter);
      } catch {
        // Column already exists
      }
    }
  }

  upsertProgress({
    profileId = "default",
    contentId,
    contentType = "movie",
    title = "",
    poster = "",
    season = 0,
    episode = 0,
    episodeTitle = "",
    positionSec = 0,
    durationSec = 0,
    completed,
    deviceName = "",
    logHistory = true,
  }) {
    const now = Date.now();
    const s = Number(season) || 0;
    const e = Number(episode) || 0;
    const pos = Number(positionSec) || 0;
    const dur = Number(durationSec) || 0;
    const isCompleted =
      typeof completed === "boolean"
        ? completed ? 1 : 0
        : dur > 0 && pos / dur >= 0.9
          ? 1
          : 0;

    this.db
      .prepare(
        `INSERT INTO watch_progress (
          profile_id, content_id, content_type, title, poster,
          season, episode, episode_title, position_sec, duration_sec, completed, device_name, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(profile_id, content_id, season, episode) DO UPDATE SET
          content_type = excluded.content_type,
          title = CASE WHEN excluded.title != '' THEN excluded.title ELSE watch_progress.title END,
          poster = CASE WHEN excluded.poster != '' THEN excluded.poster ELSE watch_progress.poster END,
          episode_title = CASE WHEN excluded.episode_title != '' THEN excluded.episode_title ELSE watch_progress.episode_title END,
          position_sec = excluded.position_sec,
          duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE watch_progress.duration_sec END,
          completed = excluded.completed,
          device_name = excluded.device_name,
          updated_at = excluded.updated_at`
      )
      .run(
        profileId,
        contentId,
        contentType,
        title,
        poster,
        s,
        e,
        episodeTitle,
        pos,
        dur,
        isCompleted,
        deviceName,
        now
      );

    if (logHistory) {
      this.db
        .prepare(
          `INSERT INTO watch_history (
            profile_id, content_id, content_type, title, season, episode, episode_title,
            position_sec, duration_sec, device_name, watched_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(profileId, contentId, contentType, title, s, e, episodeTitle, pos, dur, deviceName, now);
    }

    return this.getProgress(contentId, { profileId, season: s, episode: e });
  }

  /**
   * Processes a periodic playback heartbeat pulse from an Apple TV or web player.
   * Updates the live session table, persists resume progress, throttles history writes,
   * and advances series "Up Next" when an episode completes.
   */
  recordHeartbeat({
    sessionId,
    profileId = "default",
    contentId,
    contentType = "movie",
    title = "",
    poster = "",
    season = 0,
    episode = 0,
    episodeTitle = "",
    nextSeason = 0,
    nextEpisode = 0,
    positionSec = 0,
    durationSec = 0,
    state = "playing",
    deviceName = "Apple TV",
  }) {
    const now = Date.now();
    const s = Number(season) || 0;
    const e = Number(episode) || 0;
    const sid = sessionId || `${profileId}:${deviceName}:${contentId}:S${s}E${e}`;
    const existing = this.db
      .prepare(`SELECT started_at, last_history_at, state FROM active_playback_sessions WHERE session_id = ?`)
      .get(sid);

    const shouldLogHistory =
      !existing ||
      existing.state !== state ||
      state === "stopped" ||
      now - (existing.last_history_at || 0) >= 60_000;

    const progress = this.upsertProgress({
      profileId,
      contentId,
      contentType: s > 0 || e > 0 ? "series" : contentType,
      title,
      poster,
      season: s,
      episode: e,
      episodeTitle,
      positionSec,
      durationSec,
      deviceName,
      logHistory: shouldLogHistory,
    });

    // If an episode just completed and the player knows the next episode, seed Up Next
    let nextUp = null;
    if (progress?.completed && Number(nextSeason) > 0 && Number(nextEpisode) > 0) {
      const alreadyTracked = this.getProgress(contentId, {
        profileId,
        season: Number(nextSeason),
        episode: Number(nextEpisode),
      });
      if (!alreadyTracked) {
        nextUp = this.upsertProgress({
          profileId,
          contentId,
          contentType: "series",
          title,
          poster,
          season: Number(nextSeason),
          episode: Number(nextEpisode),
          episodeTitle: "",
          positionSec: 0,
          durationSec: 0,
          completed: false,
          deviceName,
          logHistory: false,
        });
      }
    }

    if (state === "stopped") {
      this.db.prepare(`DELETE FROM active_playback_sessions WHERE session_id = ?`).run(sid);
    } else {
      this.db
        .prepare(
          `INSERT INTO active_playback_sessions (
            session_id, profile_id, content_id, content_type, title, poster,
            season, episode, episode_title, position_sec, duration_sec,
            state, device_name, started_at, last_heartbeat_at, last_history_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            title = CASE WHEN excluded.title != '' THEN excluded.title ELSE active_playback_sessions.title END,
            poster = CASE WHEN excluded.poster != '' THEN excluded.poster ELSE active_playback_sessions.poster END,
            season = excluded.season,
            episode = excluded.episode,
            episode_title = CASE WHEN excluded.episode_title != '' THEN excluded.episode_title ELSE active_playback_sessions.episode_title END,
            position_sec = excluded.position_sec,
            duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE active_playback_sessions.duration_sec END,
            state = excluded.state,
            device_name = excluded.device_name,
            last_heartbeat_at = excluded.last_heartbeat_at,
            last_history_at = CASE WHEN ? = 1 THEN excluded.last_heartbeat_at ELSE active_playback_sessions.last_history_at END`
        )
        .run(
          sid,
          profileId,
          contentId,
          s > 0 || e > 0 ? "series" : contentType,
          title,
          poster,
          s,
          e,
          episodeTitle,
          Number(positionSec) || 0,
          Number(durationSec) || 0,
          state,
          deviceName,
          existing?.started_at || now,
          now,
          shouldLogHistory ? now : existing?.last_history_at || 0,
          shouldLogHistory ? 1 : 0
        );
    }

    return {
      sessionId: sid,
      state,
      progress,
      nextUp,
      recordedAt: now,
    };
  }

  listActiveSessions({ profileId, ttlMs = 45_000 } = {}) {
    const cutoff = Date.now() - ttlMs;
    // Prune stale sessions older than 5 minutes so the table stays tiny
    this.db.prepare(`DELETE FROM active_playback_sessions WHERE last_heartbeat_at < ?`).run(Date.now() - 300_000);
    if (profileId) {
      return this.db
        .prepare(
          `SELECT * FROM active_playback_sessions
           WHERE profile_id = ? AND last_heartbeat_at >= ?
           ORDER BY last_heartbeat_at DESC`
        )
        .all(profileId, cutoff);
    }
    return this.db
      .prepare(
        `SELECT * FROM active_playback_sessions
         WHERE last_heartbeat_at >= ?
         ORDER BY last_heartbeat_at DESC`
      )
      .all(cutoff);
  }

  getProgress(contentId, { profileId = "default", season = 0, episode = 0 } = {}) {
    return (
      this.db
        .prepare(
          `SELECT * FROM watch_progress
           WHERE profile_id = ? AND content_id = ? AND season = ? AND episode = ?`
        )
        .get(profileId, contentId, Number(season) || 0, Number(episode) || 0) || null
    );
  }

  getSeriesProgress(contentId, { profileId = "default" } = {}) {
    const episodes = this.db
      .prepare(
        `SELECT * FROM watch_progress
         WHERE profile_id = ? AND content_id = ?
         ORDER BY season ASC, episode ASC`
      )
      .all(profileId, contentId);

    const latestByTime = [...episodes].sort((a, b) => b.updated_at - a.updated_at)[0] || null;
    const inProgress = [...episodes]
      .filter((ep) => !ep.completed)
      .sort((a, b) => b.updated_at - a.updated_at)[0] || null;

    let resumeTarget = inProgress;
    if (!resumeTarget && latestByTime && latestByTime.completed && latestByTime.season > 0) {
      resumeTarget = {
        content_id: contentId,
        content_type: "series",
        title: latestByTime.title,
        poster: latestByTime.poster,
        season: latestByTime.season,
        episode: latestByTime.episode + 1,
        episode_title: "",
        position_sec: 0,
        duration_sec: 0,
        completed: 0,
        inferred_next_up: true,
      };
    }

    return {
      contentId,
      profileId,
      episodeCount: episodes.length,
      completedCount: episodes.filter((e) => e.completed).length,
      latestWatched: latestByTime,
      resumeTarget,
      episodes,
    };
  }

  listProgress({ profileId = "default", includeCompleted = false, limit = 50 } = {}) {
    if (includeCompleted) {
      return this.db
        .prepare(
          `SELECT * FROM watch_progress
           WHERE profile_id = ?
           ORDER BY updated_at DESC
           LIMIT ?`
        )
        .all(profileId, limit);
    }
    // For Continue Watching / Up Next: return most recent incomplete entry per content_id
    return this.db
      .prepare(
        `SELECT wp.* FROM watch_progress wp
         INNER JOIN (
           SELECT content_id, MAX(updated_at) AS max_updated
           FROM watch_progress
           WHERE profile_id = ? AND completed = 0
           GROUP BY content_id
         ) latest
           ON wp.content_id = latest.content_id AND wp.updated_at = latest.max_updated
         WHERE wp.profile_id = ? AND wp.completed = 0
         ORDER BY wp.updated_at DESC
         LIMIT ?`
      )
      .all(profileId, profileId, limit);
  }

  deleteProgress(contentId, { profileId = "default", season, episode } = {}) {
    if (season !== undefined && episode !== undefined) {
      return this.db
        .prepare(
          `DELETE FROM watch_progress
           WHERE profile_id = ? AND content_id = ? AND season = ? AND episode = ?`
        )
        .run(profileId, contentId, Number(season), Number(episode));
    }
    this.db
      .prepare(`DELETE FROM active_playback_sessions WHERE profile_id = ? AND content_id = ?`)
      .run(profileId, contentId);
    return this.db
      .prepare(`DELETE FROM watch_progress WHERE profile_id = ? AND content_id = ?`)
      .run(profileId, contentId);
  }

  listHistory({ profileId = "default", limit = 100 } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM watch_history
         WHERE profile_id = ?
         ORDER BY watched_at DESC
         LIMIT ?`
      )
      .all(profileId, limit);
  }

  recordDomainHealth({
    providerId,
    domain,
    healthy,
    statusCode = null,
    latencyMs = null,
    error = "",
  }) {
    const existing = this.db
      .prepare(
        `SELECT consecutive_failures FROM provider_domain_health
         WHERE provider_id = ? AND domain = ?`
      )
      .get(providerId, domain);

    const consecutiveFailures = healthy
      ? 0
      : (existing?.consecutive_failures || 0) + 1;

    this.db
      .prepare(
        `INSERT INTO provider_domain_health (
          provider_id, domain, healthy, status_code, latency_ms,
          consecutive_failures, last_error, last_checked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider_id, domain) DO UPDATE SET
          healthy = excluded.healthy,
          status_code = excluded.status_code,
          latency_ms = excluded.latency_ms,
          consecutive_failures = excluded.consecutive_failures,
          last_error = excluded.last_error,
          last_checked_at = excluded.last_checked_at`
      )
      .run(
        providerId,
        domain,
        healthy ? 1 : 0,
        statusCode,
        latencyMs,
        consecutiveFailures,
        error,
        Date.now()
      );
  }

  getDomainHealth(providerId) {
    return this.db
      .prepare(
        `SELECT * FROM provider_domain_health
         WHERE provider_id = ?
         ORDER BY healthy DESC, latency_ms ASC`
      )
      .all(providerId);
  }

  upsertMediaBinding({
    providerId,
    contentId,
    mediaType = "movie",
    tmdbId = "",
    imdbId = "",
    title = "",
    year = "",
    domain = "",
    siteId = "",
    siteSlug = "",
    endpointProfile = "",
  }) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO media_domain_bindings (
          provider_id, content_id, media_type, tmdb_id, imdb_id, title, year,
          domain, site_id, site_slug, endpoint_profile, fail_count, last_verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(provider_id, content_id) DO UPDATE SET
          media_type = excluded.media_type,
          tmdb_id = CASE WHEN excluded.tmdb_id != '' THEN excluded.tmdb_id ELSE media_domain_bindings.tmdb_id END,
          imdb_id = CASE WHEN excluded.imdb_id != '' THEN excluded.imdb_id ELSE media_domain_bindings.imdb_id END,
          title = CASE WHEN excluded.title != '' THEN excluded.title ELSE media_domain_bindings.title END,
          year = CASE WHEN excluded.year != '' THEN excluded.year ELSE media_domain_bindings.year END,
          domain = CASE WHEN excluded.domain != '' THEN excluded.domain ELSE media_domain_bindings.domain END,
          site_id = CASE WHEN excluded.site_id != '' THEN excluded.site_id ELSE media_domain_bindings.site_id END,
          site_slug = CASE WHEN excluded.site_slug != '' THEN excluded.site_slug ELSE media_domain_bindings.site_slug END,
          endpoint_profile = CASE WHEN excluded.endpoint_profile != '' THEN excluded.endpoint_profile ELSE media_domain_bindings.endpoint_profile END,
          fail_count = 0,
          last_verified_at = excluded.last_verified_at`
      )
      .run(
        providerId,
        contentId,
        mediaType,
        String(tmdbId || ""),
        String(imdbId || ""),
        String(title || ""),
        String(year || ""),
        String(domain || ""),
        String(siteId || ""),
        String(siteSlug || ""),
        String(endpointProfile || ""),
        now
      );
    return this.getMediaBinding(providerId, contentId);
  }

  getMediaBinding(providerId, contentId) {
    return (
      this.db
        .prepare(
          `SELECT * FROM media_domain_bindings
           WHERE provider_id = ? AND content_id = ?`
        )
        .get(providerId, contentId) || null
    );
  }

  findMediaBindingByExternalId(providerId, { tmdbId = "", imdbId = "" } = {}) {
    if (tmdbId) {
      const hit = this.db
        .prepare(
          `SELECT * FROM media_domain_bindings
           WHERE provider_id = ? AND tmdb_id = ?
           ORDER BY last_verified_at DESC LIMIT 1`
        )
        .get(providerId, String(tmdbId));
      if (hit) return hit;
    }
    if (imdbId) {
      const hit = this.db
        .prepare(
          `SELECT * FROM media_domain_bindings
           WHERE provider_id = ? AND imdb_id = ?
           ORDER BY last_verified_at DESC LIMIT 1`
        )
        .get(providerId, String(imdbId));
      if (hit) return hit;
    }
    return null;
  }

  markMediaBindingFailed(providerId, contentId) {
    this.db
      .prepare(
        `UPDATE media_domain_bindings
         SET fail_count = fail_count + 1
         WHERE provider_id = ? AND content_id = ?`
      )
      .run(providerId, contentId);
  }

  listMediaBindings(providerId, { limit = 100 } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM media_domain_bindings
         WHERE provider_id = ?
         ORDER BY last_verified_at DESC
         LIMIT ?`
      )
      .all(providerId, limit);
  }

  addFavorite({
    profileId = "default",
    contentId,
    contentType = "movie",
    title = "",
    poster = "",
    background = "",
    releaseInfo = "",
    imdbRating = "",
  }) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO favorites (
          profile_id, content_id, content_type, title, poster, background, release_info, imdb_rating, added_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(profile_id, content_id) DO UPDATE SET
          title = CASE WHEN excluded.title != '' THEN excluded.title ELSE favorites.title END,
          poster = CASE WHEN excluded.poster != '' THEN excluded.poster ELSE favorites.poster END,
          background = CASE WHEN excluded.background != '' THEN excluded.background ELSE favorites.background END,
          release_info = CASE WHEN excluded.release_info != '' THEN excluded.release_info ELSE favorites.release_info END,
          imdb_rating = CASE WHEN excluded.imdb_rating != '' THEN excluded.imdb_rating ELSE favorites.imdb_rating END,
          added_at = excluded.added_at`
      )
      .run(profileId, contentId, contentType, title, poster, background, releaseInfo, imdbRating, now);
    return this.isFavorite(contentId, { profileId });
  }

  removeFavorite(contentId, { profileId = "default" } = {}) {
    this.db
      .prepare(`DELETE FROM favorites WHERE profile_id = ? AND content_id = ?`)
      .run(profileId, contentId);
  }

  isFavorite(contentId, { profileId = "default" } = {}) {
    const row = this.db
      .prepare(`SELECT 1 FROM favorites WHERE profile_id = ? AND content_id = ?`)
      .get(profileId, contentId);
    return Boolean(row);
  }

  listFavorites({ profileId = "default", limit = 200 } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM favorites
         WHERE profile_id = ?
         ORDER BY added_at DESC
         LIMIT ?`
      )
      .all(profileId, limit);
  }

  listProfiles() {
    return this.db
      .prepare(`SELECT * FROM profiles ORDER BY CASE WHEN id = 'default' THEN 0 ELSE 1 END, created_at ASC`)
      .all();
  }

  createProfile({ name, avatarColor = "blue", avatarUrl = "" }) {
    const cleanName = String(name || "").trim().slice(0, 32);
    if (!cleanName) throw new Error("Profile name is required");
    const slug = cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20);
    const id = `${slug || "profile"}-${Date.now().toString(36).slice(-4)}`;
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO profiles (id, name, avatar_color, avatar_url, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(id, cleanName, String(avatarColor || "blue"), String(avatarUrl || ""), now);
    return this.db.prepare(`SELECT * FROM profiles WHERE id = ?`).get(id);
  }

  updateProfile(id, { name, avatarColor, avatarUrl } = {}) {
    const existing = this.db.prepare(`SELECT * FROM profiles WHERE id = ?`).get(id);
    if (!existing) return null;
    const nextName = name !== undefined ? String(name).trim().slice(0, 32) || existing.name : existing.name;
    const nextColor = avatarColor !== undefined ? String(avatarColor) || existing.avatar_color : existing.avatar_color;
    const nextUrl = avatarUrl !== undefined ? String(avatarUrl) : (existing.avatar_url || "");
    this.db
      .prepare(`UPDATE profiles SET name = ?, avatar_color = ?, avatar_url = ? WHERE id = ?`)
      .run(nextName, nextColor, nextUrl, id);
    return this.db.prepare(`SELECT * FROM profiles WHERE id = ?`).get(id);
  }

  deleteProfile(id) {
    const all = this.listProfiles();
    if (all.length <= 1) throw new Error("Cannot delete the last remaining profile");
    this.db.prepare(`DELETE FROM watch_progress WHERE profile_id = ?`).run(id);
    this.db.prepare(`DELETE FROM watch_history WHERE profile_id = ?`).run(id);
    this.db.prepare(`DELETE FROM active_playback_sessions WHERE profile_id = ?`).run(id);
    this.db.prepare(`DELETE FROM favorites WHERE profile_id = ?`).run(id);
    this.db.prepare(`DELETE FROM profiles WHERE id = ?`).run(id);
    return true;
  }

  close() {
    this.db.close();
  }
}
