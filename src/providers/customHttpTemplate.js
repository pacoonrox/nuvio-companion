/**
 * Template for adding a custom domain-rotating HTTP provider.
 *
 * Always resolve the current healthy mirror via:
 *   const base = this.domainManager.getActiveDomain(this.id);
 *
 * When a domain rotates or goes offline, update providers.json (or point
 * remoteConfigUrl at a JSON manifest) and DomainManager will automatically
 * probe and promote the fastest healthy mirror without rebuilding the tvOS app.
 */

export class CustomHttpProvider {
  constructor(id, domainManager) {
    this.id = id;
    this.domainManager = domainManager;
  }

  get baseUrl() {
    return (this.domainManager.getActiveDomain(this.id) || "").replace(/\/+$/, "");
  }

  async getStreams(_stremioId, _meta = null) {
    if (!this.baseUrl) return [];
    // Implement lawful source resolution against `${this.baseUrl}/...` here.
    return [];
  }
}
