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
        position_sec REAL NOT NULL DEFAULT 0,
        duration_sec REAL NOT NULL DEFAULT 0,
        device_name TEXT DEFAULT '',
        watched_at INTEGER NOT NULL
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
    `);
  }

  upsertProgress({
    profileId = "default",
    contentId,
    contentType = "movie",
    title = "",
    poster = "",
    season = 0,
    episode = 0,
    positionSec = 0,
    durationSec = 0,
    completed,
    deviceName = "",
  }) {
    const now = Date.now();
    const isCompleted =
      typeof completed === "boolean"
        ? completed ? 1 : 0
        : durationSec > 0 && positionSec / durationSec >= 0.9
          ? 1
          : 0;

    const stmt = this.db.prepare(`
      INSERT INTO watch_progress (
        profile_id, content_id, content_type, title, poster,
        season, episode, position_sec, duration_sec, completed, device_name, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(profile_id, content_id, season, episode) DO UPDATE SET
        content_type = excluded.content_type,
        title = CASE WHEN excluded.title != '' THEN excluded.title ELSE watch_progress.title END,
        poster = CASE WHEN excluded.poster != '' THEN excluded.poster ELSE watch_progress.poster END,
        position_sec = excluded.position_sec,
        duration_sec = CASE WHEN excluded.duration_sec > 0 THEN excluded.duration_sec ELSE watch_progress.duration_sec END,
        completed = excluded.completed,
        device_name = excluded.device_name,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      profileId,
      contentId,
      contentType,
      title,
      poster,
      Number(season) || 0,
      Number(episode) || 0,
      Number(positionSec) || 0,
      Number(durationSec) || 0,
      isCompleted,
      deviceName,
      now
    );

    this.db
      .prepare(
        `INSERT INTO watch_history (
          profile_id, content_id, content_type, title, season, episode,
          position_sec, duration_sec, device_name, watched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        profileId,
        contentId,
        contentType,
        title,
        Number(season) || 0,
        Number(episode) || 0,
        Number(positionSec) || 0,
        Number(durationSec) || 0,
        deviceName,
        now
      );

    return this.getProgress(contentId, { profileId, season, episode });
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
    return this.db
      .prepare(
        `SELECT * FROM watch_progress
         WHERE profile_id = ? AND completed = 0
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(profileId, limit);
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

  close() {
    this.db.close();
  }
}
