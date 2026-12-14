import fs from "node:fs";
import path from "node:path";

/**
 * DomainManager tracks candidate domains/mirrors per provider, probes their health,
 * promotes the fastest healthy mirror automatically when domains rotate or go down,
 * and supports optional remote JSON config syncing without rebuilding the Apple TV app.
 */
export class DomainManager {
  constructor({ configPath, defaultConfigPath = "", db, remoteConfigUrl = "" }) {
    this.configPath = configPath;
    this.defaultConfigPath = defaultConfigPath;
    this.db = db;
    this.remoteConfigUrl = remoteConfigUrl;
    this.config = { providers: [] };
    this.activeDomains = new Map();
    this.timer = null;
    this.#ensureConfigExists();
    this.loadConfig();
  }

  #ensureConfigExists() {
    if (!fs.existsSync(this.configPath) && this.defaultConfigPath && fs.existsSync(this.defaultConfigPath)) {
      fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
      fs.copyFileSync(this.defaultConfigPath, this.configPath);
    }
  }

  loadConfig() {
    const raw = fs.readFileSync(this.configPath, "utf-8");
    const parsed = JSON.parse(raw);
    this.config = parsed;
    if (!this.remoteConfigUrl && parsed.remoteConfigUrl) {
      this.remoteConfigUrl = parsed.remoteConfigUrl;
    }
    for (const provider of this.config.providers || []) {
      if (!this.activeDomains.has(provider.id) && provider.domains?.length > 0) {
        this.activeDomains.set(provider.id, provider.domains[0]);
      }
    }
    return this.config;
  }

  saveConfig() {
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2) + "\n", "utf-8");
  }

  getProvidersConfig() {
    return this.config.providers || [];
  }

  getProviderConfig(providerId) {
    return (this.config.providers || []).find((p) => p.id === providerId) || null;
  }

  getActiveDomain(providerId) {
    const active = this.activeDomains.get(providerId);
    if (active) return active;
    const cfg = this.getProviderConfig(providerId);
    return cfg?.domains?.[0] || null;
  }

  updateProviderDomains(providerId, domains) {
    const provider = this.getProviderConfig(providerId);
    if (!provider) {
      throw new Error(`Unknown provider: ${providerId}`);
    }
    const cleaned = domains
      .map((d) => String(d).trim().replace(/\/+$/, ""))
      .filter((d) => /^https?:\/\//i.test(d));
    if (cleaned.length === 0) {
      throw new Error("At least one valid http(s) domain is required");
    }
    provider.domains = cleaned;
    this.activeDomains.set(providerId, cleaned[0]);
    this.saveConfig();
    return provider;
  }

  async syncRemoteConfig() {
    if (!this.remoteConfigUrl) return { synced: false, reason: "no_remote_url" };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(this.remoteConfigUrl, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const remote = await res.json();
      if (!Array.isArray(remote.providers)) {
        throw new Error("Remote config missing providers array");
      }
      for (const remoteProv of remote.providers) {
        const local = this.getProviderConfig(remoteProv.id);
        if (local && Array.isArray(remoteProv.domains) && remoteProv.domains.length > 0) {
          local.domains = remoteProv.domains;
        }
      }
      this.saveConfig();
      return { synced: true, updatedAt: Date.now() };
    } finally {
      clearTimeout(timeout);
    }
  }

  async checkProvider(providerId) {
    const provider = this.getProviderConfig(providerId);
    if (!provider) throw new Error(`Unknown provider: ${providerId}`);

    const healthPath = provider.healthPath || "/";
    const timeoutMs = provider.timeoutMs || 6000;
    const results = [];

    for (const rawDomain of provider.domains || []) {
      const domain = rawDomain.replace(/\/+$/, "");
      const url = `${domain}${healthPath.startsWith("/") ? healthPath : `/${healthPath}`}`;
      const start = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(url, {
          method: "GET",
          redirect: "follow",
          signal: controller.signal,
          headers: { "User-Agent": "NuvioCompanion/0.1" },
        });
        const latencyMs = Date.now() - start;
        const healthy = res.status >= 200 && res.status < 400;
        this.db.recordDomainHealth({
          providerId,
          domain,
          healthy,
          statusCode: res.status,
          latencyMs,
          error: healthy ? "" : `HTTP ${res.status}`,
        });
        results.push({ domain, healthy, statusCode: res.status, latencyMs });
      } catch (err) {
        const latencyMs = Date.now() - start;
        const message = err?.name === "AbortError" ? `Timeout (${timeoutMs}ms)` : String(err?.message || err);
        this.db.recordDomainHealth({
          providerId,
          domain,
          healthy: false,
          statusCode: null,
          latencyMs,
          error: message,
        });
        results.push({ domain, healthy: false, statusCode: null, latencyMs, error: message });
      } finally {
        clearTimeout(timer);
      }
    }

    const best = results
      .filter((r) => r.healthy)
      .sort((a, b) => a.latencyMs - b.latencyMs)[0];

    if (best) {
      this.activeDomains.set(providerId, best.domain);
    }

    return {
      providerId,
      activeDomain: this.getActiveDomain(providerId),
      results,
    };
  }

  async checkAll({ onlyEnabled = true } = {}) {
    const targets = (this.config.providers || []).filter((p) => !onlyEnabled || p.enabled);
    const checks = [];
    for (const provider of targets) {
      checks.push(await this.checkProvider(provider.id));
    }
    return checks;
  }

  getStatusSummary() {
    return (this.config.providers || []).map((provider) => ({
      id: provider.id,
      name: provider.name,
      type: provider.type,
      enabled: Boolean(provider.enabled),
      activeDomain: this.getActiveDomain(provider.id),
      domains: provider.domains || [],
      notes: provider.notes || "",
      health: this.db.getDomainHealth(provider.id),
    }));
  }

  startBackgroundChecks(intervalSec = 300) {
    if (this.timer) clearInterval(this.timer);
    // Run an initial non-blocking health probe shortly after startup
    setTimeout(() => {
      this.checkAll({ onlyEnabled: true }).catch((err) => {
        console.error("[DomainManager] initial health check failed:", err.message);
      });
    }, 1500);

    this.timer = setInterval(async () => {
      try {
        if (this.remoteConfigUrl) {
          await this.syncRemoteConfig().catch(() => {});
        }
        await this.checkAll({ onlyEnabled: true });
      } catch (err) {
        console.error("[DomainManager] periodic health check failed:", err.message);
      }
    }, Math.max(30, intervalSec) * 1000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}
