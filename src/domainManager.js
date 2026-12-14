import fs from "node:fs";
import path from "node:path";

const DEFAULT_PARKED_PATTERNS = [
  /this domain is for sale/i,
  /domain_sale/i,
  /sedoparking/i,
  /hugedomains/i,
  /afternic/i,
  /dan\.com/i,
  /buy this domain/i,
  /parked free, courtesy of/i,
  /account suspended/i,
  /cgi-sys\/suspendedpage/i,
];

const PARKED_HOST_RE = /^ww\d+\./i;

function normalizeOrigin(raw) {
  try {
    const u = new URL(String(raw).trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

function isParkedResponse(finalUrl, bodySnippet, extraPatterns = []) {
  try {
    const host = new URL(finalUrl).hostname;
    if (PARKED_HOST_RE.test(host)) return true;
  } catch {
    // ignore
  }
  const allPatterns = [...DEFAULT_PARKED_PATTERNS, ...extraPatterns];
  return allPatterns.some((re) => re.test(bodySnippet));
}

/**
 * DomainManager tracks candidate domains/mirrors per provider, probes their health,
 * follows redirects to auto-discover rotated domains while rejecting parked/for-sale
 * pages, promotes the fastest healthy mirror automatically, and supports optional
 * remote JSON config syncing without rebuilding the Apple TV app.
 */
export class DomainManager {
  constructor({ configPath, defaultConfigPath = "", db, remoteConfigUrl = "" }) {
    this.configPath = configPath;
    this.defaultConfigPath = defaultConfigPath;
    this.db = db;
    this.remoteConfigUrl = remoteConfigUrl;
    this.config = { providers: [] };
    this.activeDomains = new Map();
    this.healthyDomains = new Map();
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

  getHealthyDomains(providerId) {
    const healthy = this.healthyDomains.get(providerId);
    if (healthy && healthy.length > 0) return [...healthy];
    const cfg = this.getProviderConfig(providerId);
    return (cfg?.domains || []).map((d) => d.replace(/\/+$/, ""));
  }

  updateProviderDomains(providerId, domains) {
    const provider = this.getProviderConfig(providerId);
    if (!provider) {
      throw new Error(`Unknown provider: ${providerId}`);
    }
    const cleaned = [...new Set(
      domains
        .map((d) => normalizeOrigin(d))
        .filter(Boolean)
    )];
    if (cleaned.length === 0) {
      throw new Error("At least one valid http(s) domain is required");
    }
    provider.domains = cleaned;
    this.activeDomains.set(providerId, cleaned[0]);
    this.saveConfig();
    return provider;
  }

  /**
   * Hot-update provider format/routing config (endpoints, subdomains, discovery
   * seeds, headers) when the upstream site switches format or subdomain layout.
   */
  updateProviderConfig(providerId, patch = {}) {
    const provider = this.getProviderConfig(providerId);
    if (!provider) {
      throw new Error(`Unknown provider: ${providerId}`);
    }
    const allowedFields = [
      "enabled",
      "domains",
      "subdomainPrefixes",
      "discoverySeeds",
      "scrapeDiscoveryUrls",
      "domainPattern",
      "healthPath",
      "movieEndpoint",
      "tvEndpoint",
      "movieEndpoints",
      "tvEndpoints",
      "searchEndpoints",
      "headers",
      "timeoutMs",
      "notes",
    ];
    for (const key of allowedFields) {
      if (patch[key] !== undefined) {
        if (key === "domains" && Array.isArray(patch.domains)) {
          provider.domains = [...new Set(patch.domains.map((d) => normalizeOrigin(d)).filter(Boolean))];
        } else {
          provider[key] = patch[key];
        }
      }
    }
    this.saveConfig();
    return provider;
  }

  /**
   * Expands configured domains with optional subdomain prefixes so subdomain
   * rotations (e.g. www. -> app. / watch. / api.) are probed automatically.
   */
  expandCandidateDomains(provider) {
    const baseList = [...new Set((provider.domains || []).map((d) => normalizeOrigin(d)).filter(Boolean))];
    const prefixes = Array.isArray(provider.subdomainPrefixes) ? provider.subdomainPrefixes : [];
    if (prefixes.length === 0) return baseList;

    const expanded = new Set(baseList);
    for (const origin of baseList) {
      try {
        const u = new URL(origin);
        const parts = u.hostname.split(".");
        if (parts.length < 2) continue;
        const apex = parts.slice(-2).join(".");
        for (const rawPrefix of prefixes) {
          const p = String(rawPrefix || "").trim().replace(/^\.+|\.+$/g, "");
          const host = p ? `${p}.${apex}` : apex;
          expanded.add(`${u.protocol}//${host}`);
        }
      } catch {
        // ignore invalid origin
      }
    }
    return [...expanded];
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
        if (local) {
          for (const key of [
            "domains",
            "subdomainPrefixes",
            "discoverySeeds",
            "scrapeDiscoveryUrls",
            "movieEndpoints",
            "tvEndpoints",
            "searchEndpoints",
            "headers",
          ]) {
            if (remoteProv[key] !== undefined) {
              local[key] = remoteProv[key];
            }
          }
        }
      }
      this.saveConfig();
      return { synced: true, updatedAt: Date.now() };
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Scrapes optional discovery pages (status pages, redirectors, mirror lists)
   * configured on a provider to dynamically discover rotated domains.
   */
  async discoverDomains(providerId) {
    const provider = this.getProviderConfig(providerId);
    if (!provider) throw new Error(`Unknown provider: ${providerId}`);

    const discovered = new Set();
    const timeoutMs = provider.timeoutMs || 6000;
    const domainPattern = provider.domainPattern ? new RegExp(provider.domainPattern, "gi") : null;
    const seeds = [
      ...(provider.discoverySeeds || []),
      ...(provider.scrapeDiscoveryUrls || []),
    ];

    for (const seed of seeds) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(seed, {
          method: "GET",
          redirect: "follow",
          signal: controller.signal,
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          },
        });
        const text = (await res.text()).slice(0, 64_000);
        const finalOrigin = normalizeOrigin(res.url);
        const seedOrigin = normalizeOrigin(seed);

        if (finalOrigin && finalOrigin !== seedOrigin && res.ok && !isParkedResponse(res.url, text)) {
          discovered.add(finalOrigin);
        }
        if (domainPattern) {
          const matches = text.match(domainPattern) || [];
          for (const m of matches) {
            const origin = normalizeOrigin(m.startsWith("http") ? m : `https://${m}`);
            if (origin) discovered.add(origin);
          }
        }
      } catch {
        // Best-effort discovery; unreachable seeds are skipped.
      } finally {
        clearTimeout(timer);
      }
    }

    const existing = new Set((provider.domains || []).map((d) => normalizeOrigin(d)).filter(Boolean));
    const added = [];
    for (const origin of discovered) {
      if (!existing.has(origin)) {
        existing.add(origin);
        added.push(origin);
      }
    }
    if (added.length > 0) {
      provider.domains = [...added, ...(provider.domains || [])];
      this.saveConfig();
    }

    return { providerId, discovered: [...discovered], added };
  }

  /**
   * Proactively sweeps configured base names across TLD lists (and follows
   * redirects) to discover newly spun-up or rotated mirrors before existing
   * ones die, keeping a warm pool of live non-parked hosts ready to hot-swap.
   */
  async scavengeProactiveDomains(providerId) {
    const provider = this.getProviderConfig(providerId);
    if (!provider) throw new Error(`Unknown provider: ${providerId}`);

    const baseNames = Array.isArray(provider.proactiveBaseNames) ? provider.proactiveBaseNames : [];
    const tlds = Array.isArray(provider.proactiveTlds) ? provider.proactiveTlds : [];
    if (baseNames.length === 0 || tlds.length === 0) {
      return { providerId, scanned: 0, added: [] };
    }

    const candidates = [];
    for (const base of baseNames) {
      for (const tld of tlds) {
        const cleanTld = String(tld).replace(/^\.+/, "");
        candidates.push(`https://${base}.${cleanTld}`);
        candidates.push(`https://www.${base}.${cleanTld}`);
      }
    }

    const extraParked = (provider.parkedPatterns || []).map((p) => new RegExp(p, "i"));
    const timeoutMs = Math.min(4500, provider.timeoutMs || 4500);
    const discovered = new Set();

    // Probe in bounded concurrent batches of 10 so we stay gentle & fast
    for (let i = 0; i < candidates.length; i += 10) {
      const batch = candidates.slice(i, i + 10);
      await Promise.all(
        batch.map(async (candidate) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            const res = await fetch(candidate, {
              method: "GET",
              redirect: "follow",
              signal: controller.signal,
              headers: {
                "User-Agent":
                  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
              },
            });
            if (res.status < 200 || res.status >= 400) return;
            const finalUrl = res.url || candidate;
            if (/suspendedpage/i.test(finalUrl)) return;
            const snippet = (await res.text()).slice(0, 8192);
            if (isParkedResponse(finalUrl, snippet, extraParked)) return;
            const origin = normalizeOrigin(finalUrl);
            if (origin) discovered.add(origin);
          } catch {
            // Unreachable candidate
          } finally {
            clearTimeout(timer);
          }
        })
      );
    }

    const existing = new Set((provider.domains || []).map((d) => normalizeOrigin(d)).filter(Boolean));
    const added = [];
    for (const origin of discovered) {
      if (!existing.has(origin)) {
        existing.add(origin);
        added.push(origin);
      }
    }
    if (added.length > 0) {
      provider.domains = [...(provider.domains || []), ...added];
      this.saveConfig();
    }

    return { providerId, scanned: candidates.length, liveFound: discovered.size, added };
  }

  async checkProvider(providerId, { runDiscovery = false } = {}) {
    const provider = this.getProviderConfig(providerId);
    if (!provider) throw new Error(`Unknown provider: ${providerId}`);

    if (runDiscovery && ((provider.discoverySeeds?.length || 0) > 0 || (provider.scrapeDiscoveryUrls?.length || 0) > 0)) {
      await this.discoverDomains(providerId).catch(() => {});
    }

    const healthPath = provider.healthPath || "/";
    const timeoutMs = provider.timeoutMs || 6000;
    const extraParked = (provider.parkedPatterns || []).map((p) => new RegExp(p, "i"));
    const results = [];
    let configDirty = false;

    const candidates = this.expandCandidateDomains(provider);

    for (const domain of candidates) {
      const url = `${domain}${healthPath.startsWith("/") ? healthPath : `/${healthPath}`}`;
      const start = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await fetch(url, {
          method: "GET",
          redirect: "follow",
          signal: controller.signal,
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          },
        });
        const latencyMs = Date.now() - start;
        const snippet = (await res.text()).slice(0, 16_384);
        const parked = isParkedResponse(res.url || url, snippet, extraParked);
        const healthy = res.status >= 200 && res.status < 400 && !parked;
        const finalOrigin = normalizeOrigin(res.url || url);
        const effectiveDomain = healthy && finalOrigin ? finalOrigin : domain;

        if (healthy && finalOrigin && finalOrigin !== domain && !provider.domains.includes(finalOrigin)) {
          provider.domains.unshift(finalOrigin);
          configDirty = true;
        }

        const error = parked
          ? "Parked or for-sale domain"
          : healthy
            ? ""
            : `HTTP ${res.status}`;

        this.db.recordDomainHealth({
          providerId,
          domain: effectiveDomain,
          healthy,
          statusCode: res.status,
          latencyMs,
          error,
        });
        results.push({
          domain,
          resolvedDomain: effectiveDomain,
          healthy,
          parked,
          statusCode: res.status,
          latencyMs,
          ...(error ? { error } : {}),
        });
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

    if (configDirty) {
      this.saveConfig();
    }

    const healthySorted = results
      .filter((r) => r.healthy)
      .sort((a, b) => a.latencyMs - b.latencyMs);

    if (healthySorted.length > 0) {
      const orderedOrigins = [...new Set(healthySorted.map((r) => r.resolvedDomain || r.domain))];
      this.healthyDomains.set(providerId, orderedOrigins);
      this.activeDomains.set(providerId, orderedOrigins[0]);
    } else {
      this.healthyDomains.set(providerId, []);
    }

    // Proactive self-healing: if healthy mirrors drop below 2, sweep for new hosts
    const minHealthy = provider.minHealthyDomains ?? 2;
    if (healthySorted.length < minHealthy && !this._scavenging?.has(providerId)) {
      this._scavenging = this._scavenging || new Set();
      this._scavenging.add(providerId);
      this.scavengeProactiveDomains(providerId)
        .then((res) => {
          if (res.added.length > 0) {
            return this.checkProvider(providerId, { runDiscovery: false });
          }
        })
        .catch(() => {})
        .finally(() => this._scavenging.delete(providerId));
    }

    return {
      providerId,
      activeDomain: this.getActiveDomain(providerId),
      healthyCount: healthySorted.length,
      results,
    };
  }

  async checkAll({ onlyEnabled = true, runDiscovery = true } = {}) {
    const targets = (this.config.providers || []).filter((p) => !onlyEnabled || p.enabled);
    const checks = [];
    for (const provider of targets) {
      checks.push(await this.checkProvider(provider.id, { runDiscovery }));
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
      healthyDomains: this.healthyDomains.get(provider.id) || [],
      domains: provider.domains || [],
      discoverySeeds: provider.discoverySeeds || [],
      notes: provider.notes || "",
      health: this.db.getDomainHealth(provider.id),
    }));
  }

  startBackgroundChecks(intervalSec = 300) {
    if (this.timer) clearInterval(this.timer);
    // Run an initial non-blocking health probe shortly after startup
    setTimeout(() => {
      this.checkAll({ onlyEnabled: true, runDiscovery: true }).catch((err) => {
        console.error("[DomainManager] initial health check failed:", err.message);
      });
    }, 1500);

    this.timer = setInterval(async () => {
      try {
        if (this.remoteConfigUrl) {
          await this.syncRemoteConfig().catch(() => {});
        }
        await this.checkAll({ onlyEnabled: true, runDiscovery: true });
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
