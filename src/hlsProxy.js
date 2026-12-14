/**
 * Lightweight HLS (.m3u8) Ad-Stripping & Header-Forwarding Proxy.
 *
 * - Strips known ad-network segment URLs and SSAI ad discontinuity blocks
 *   (e.g. SCTE-35 / EXT-X-DATERANGE ad cues and ad-CDN discontinuity segments).
 * - Resolves relative playlist URLs to absolute URLs so Apple TV's native
 *   AetherEngine / MPVKit can stream video segments cleanly with full bandwidth.
 */

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const AD_URL_PATTERNS = [
  /doubleclick\.net/i,
  /googlesyndication\.com/i,
  /googleadservices\.com/i,
  /adnxs\.com/i,
  /pubmatic\.com/i,
  /popads\.net/i,
  /exoclick\.com/i,
  /juicyads\.com/i,
  /trafficjunky/i,
  /propellerads/i,
  /vast\.xml/i,
  /\/ads?\//i,
  /\/adbreak/i,
  /\/preroll/i,
  /\/midroll/i,
  /adserver\./i,
  /adsystem\./i,
];

export function isAdUrl(url) {
  const s = String(url || "");
  return AD_URL_PATTERNS.some((re) => re.test(s));
}

function resolveUrl(base, rel) {
  try {
    return new URL(rel, base).toString();
  } catch {
    return rel;
  }
}

/**
 * Cleans an HLS playlist (master or media):
 * - Drops ad-network segments and SCTE-35 ad cue markers.
 * - Drops #EXT-X-DISCONTINUITY blocks whose segments match ad URLs.
 * - Rewrites relative URIs to absolute URLs (and nests child .m3u8 playlists
 *   through proxyBaseUrl so ad-stripping applies to variant playlists too).
 */
export function cleanHlsPlaylist(playlistText, playlistUrl, { proxyBaseUrl = "", referer = "", origin = "" } = {}) {
  const lines = String(playlistText || "").split(/\r?\n/);
  const out = [];
  let skippingAdSegment = false;
  let inAdDiscontinuity = false;

  const wrapVariant = (absUrl) => {
    if (!proxyBaseUrl) return absUrl;
    const params = new URLSearchParams({ url: absUrl });
    if (referer) params.set("referer", referer);
    if (origin) params.set("origin", origin);
    return `${proxyBaseUrl}?${params.toString()}`;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      out.push(line);
      continue;
    }

    // Strip SCTE-35 / ad cue markers
    if (
      trimmed.startsWith("#EXT-X-CUE-OUT") ||
      trimmed.startsWith("#EXT-X-CUE-IN") ||
      trimmed.startsWith("#EXT-OATCLS-SCTE35") ||
      (trimmed.startsWith("#EXT-X-DATERANGE") && /SCTE35|AD|PROMO/i.test(trimmed))
    ) {
      if (trimmed.startsWith("#EXT-X-CUE-OUT")) inAdDiscontinuity = true;
      if (trimmed.startsWith("#EXT-X-CUE-IN")) inAdDiscontinuity = false;
      continue;
    }

    if (trimmed === "#EXT-X-DISCONTINUITY") {
      // Peek ahead to see if the next media URI is an ad URL
      let nextUri = "";
      for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
        const probe = lines[j].trim();
        if (probe && !probe.startsWith("#")) {
          nextUri = resolveUrl(playlistUrl, probe);
          break;
        }
      }
      if (nextUri && isAdUrl(nextUri)) {
        inAdDiscontinuity = true;
        continue;
      }
      if (inAdDiscontinuity) {
        inAdDiscontinuity = false;
        continue;
      }
      out.push(line);
      continue;
    }

    if (inAdDiscontinuity) {
      continue;
    }

    // Handle URI="..." attributes inside tags like #EXT-X-MEDIA or #EXT-X-KEY
    if (trimmed.startsWith("#")) {
      if (trimmed.startsWith("#EXTINF:")) {
        // Peek at the segment URI right below EXTINF
        const nextLine = (lines[i + 1] || "").trim();
        if (nextLine && !nextLine.startsWith("#") && isAdUrl(resolveUrl(playlistUrl, nextLine))) {
          skippingAdSegment = true;
          continue;
        }
      }
      if (trimmed.includes('URI="')) {
        const rewritten = line.replace(/URI="([^"]+)"/g, (_m, uri) => {
          const abs = resolveUrl(playlistUrl, uri);
          const finalUri = abs.includes(".m3u8") ? wrapVariant(abs) : abs;
          return `URI="${finalUri}"`;
        });
        out.push(rewritten);
      } else {
        out.push(line);
      }
      continue;
    }

    if (skippingAdSegment) {
      skippingAdSegment = false;
      continue;
    }

    const absUrl = resolveUrl(playlistUrl, trimmed);
    if (isAdUrl(absUrl)) continue;

    // Route child .m3u8 variant playlists through the ad-stripping proxy;
    // keep video segments direct for full native Apple TV bandwidth.
    if (absUrl.toLowerCase().includes(".m3u8")) {
      out.push(wrapVariant(absUrl));
    } else {
      out.push(absUrl);
    }
  }

  return out.join("\n");
}

export async function handleHlsProxyRequest(req, res) {
  const targetUrl = String(req.query.url || "").trim();
  if (!/^https?:\/\//i.test(targetUrl)) {
    return res.status(400).send("Invalid url parameter");
  }
  if (isAdUrl(targetUrl)) {
    return res.status(204).end();
  }

  const referer = String(req.query.referer || "").trim();
  const origin = String(req.query.origin || "").trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  try {
    const headers = { "User-Agent": USER_AGENT, Accept: "*/*" };
    if (referer) headers.Referer = referer;
    if (origin) headers.Origin = origin;

    const upstream = await fetch(targetUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers,
    });

    if (!upstream.ok) {
      return res.status(upstream.status).send(`Upstream HTTP ${upstream.status}`);
    }

    const text = await upstream.text();
    const hostHeader = req.get("host") || "192.168.1.237:7080";
    const proxyBaseUrl = `${req.protocol}://${hostHeader}/proxy/hls`;
    const cleaned = cleanHlsPlaylist(text, upstream.url || targetUrl, {
      proxyBaseUrl,
      referer,
      origin,
    });

    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.send(cleaned);
  } catch (err) {
    res.status(502).send(`HLS proxy error: ${err?.message || err}`);
  } finally {
    clearTimeout(timer);
  }
}
