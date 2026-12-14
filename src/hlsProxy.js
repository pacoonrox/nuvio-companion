import { Readable } from "node:stream";

/**
 * Lightweight HLS (.m3u8) Ad-Stripping & Apple AVPlayer Compatibility Proxy.
 *
 * - Strips known ad-network segment URLs and SSAI ad discontinuity blocks.
 * - Detects disguised segment URLs (.webp, .jpg, .js, .txt, .svg, etc.) and
 *   rewrites them through /proxy/seg/ with proper Apple AVPlayer extensions
 *   (.mp4 / .m4s / .ts) and MIME types (video/mp4, video/iso.segment, video/mp2t)
 *   streamed zero-copy over LAN so tvOS AVPlayer never stalls on fake MIME types.
 */

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const VALID_MEDIA_EXT_RE = /\.(?:m4s|mp4|m4v|m4a|ts|aac|cmfv|cmfa|vtt|webvtt)$/i;

function needsSegmentProxy(url) {
  try {
    const pathname = new URL(url).pathname;
    return !VALID_MEDIA_EXT_RE.test(pathname);
  } catch {
    return !VALID_MEDIA_EXT_RE.test(String(url || "").split("?")[0]);
  }
}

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

export function cleanHlsPlaylist(
  playlistText,
  playlistUrl,
  { proxyBaseUrl = "", segProxyBaseUrl = "", referer = "", origin = "", proxyAllSegments = false } = {}
) {
  const lines = String(playlistText || "").split(/\r?\n/);
  const hasFmp4Map = lines.some((l) => l.trim().startsWith("#EXT-X-MAP:"));
  const out = [];
  let skippingAdSegment = false;
  let inAdDiscontinuity = false;

  const wrapVariant = (absUrl) => {
    if (!proxyBaseUrl) return absUrl;
    const params = new URLSearchParams({ url: absUrl });
    if (referer) params.set("referer", referer);
    if (origin) params.set("origin", origin);
    if (proxyAllSegments) params.set("cors", "1");
    const base = proxyBaseUrl.endsWith(".m3u8") ? proxyBaseUrl : `${proxyBaseUrl}/index.m3u8`;
    return `${base}?${params.toString()}`;
  };

  const wrapSegment = (absUrl, filename) => {
    if (!segProxyBaseUrl) return absUrl;
    const params = new URLSearchParams({ url: absUrl });
    if (referer) params.set("referer", referer);
    if (origin) params.set("origin", origin);
    return `${segProxyBaseUrl}/${filename}?${params.toString()}`;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      out.push(line);
      continue;
    }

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

    if (inAdDiscontinuity) continue;

    if (trimmed.startsWith("#")) {
      if (trimmed.startsWith("#EXTINF:")) {
        const nextLine = (lines[i + 1] || "").trim();
        if (nextLine && !nextLine.startsWith("#") && isAdUrl(resolveUrl(playlistUrl, nextLine))) {
          skippingAdSegment = true;
          continue;
        }
      }
      if (trimmed.includes('URI="')) {
        const isMap = trimmed.startsWith("#EXT-X-MAP:");
        const rewritten = line.replace(/URI="([^"]+)"/g, (_m, uri) => {
          const abs = resolveUrl(playlistUrl, uri);
          if (abs.toLowerCase().includes(".m3u8")) {
            return `URI="${wrapVariant(abs)}"`;
          }
          if (isMap && segProxyBaseUrl && needsSegmentProxy(abs)) {
            return `URI="${wrapSegment(abs, "init.mp4")}"`;
          }
          return `URI="${abs}"`;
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

    if (absUrl.toLowerCase().includes(".m3u8")) {
      out.push(wrapVariant(absUrl));
    } else if (segProxyBaseUrl && (proxyAllSegments || needsSegmentProxy(absUrl))) {
      // Rewrite disguised segment URLs (and all segments when cors=1 for web/Tizen clients)
      // so players always receive valid MIME types + Access-Control-Allow-Origin: *.
      out.push(wrapSegment(absUrl, hasFmp4Map ? "seg.m4s" : "seg.ts"));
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
    const hostHeader = req.get("host") || "localhost:7080";
    const proxyBaseUrl = `${req.protocol}://${hostHeader}/proxy/hls`;
    const segProxyBaseUrl = `${req.protocol}://${hostHeader}/proxy/seg`;
    const proxyAllSegments = String(req.query.cors || "") === "1";
    const cleaned = cleanHlsPlaylist(text, upstream.url || targetUrl, {
      proxyBaseUrl,
      segProxyBaseUrl,
      referer,
      origin,
      proxyAllSegments,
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

export async function handleSegmentProxyRequest(req, res) {
  const targetUrl = String(req.query.url || "").trim();
  if (!/^https?:\/\//i.test(targetUrl)) {
    return res.status(400).send("Invalid url parameter");
  }

  const filename = String(req.params.filename || "seg.ts").toLowerCase();
  const contentType = filename.endsWith(".mp4")
    ? "video/mp4"
    : filename.endsWith(".m4s")
      ? "video/iso.segment"
      : "video/mp2t";

  const referer = String(req.query.referer || "").trim();
  const origin = String(req.query.origin || "").trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);

  req.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  try {
    const headers = { "User-Agent": USER_AGENT, Accept: "*/*" };
    if (referer) headers.Referer = referer;
    if (origin) headers.Origin = origin;
    if (req.headers.range) headers.Range = req.headers.range;

    const upstream = await fetch(targetUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers,
    });

    if (!upstream.ok && upstream.status !== 206) {
      return res.status(upstream.status).end();
    }

    res.status(upstream.status);
    res.setHeader("Content-Type", contentType);
    const len = upstream.headers.get("content-length");
    if (len) res.setHeader("Content-Length", len);
    const cr = upstream.headers.get("content-range");
    if (cr) res.setHeader("Content-Range", cr);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "public, max-age=3600");

    if (!upstream.body) return res.end();
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on("error", () => {
      if (!res.writableEnded) res.end();
    });
    nodeStream.pipe(res);
  } catch {
    if (!res.headersSent) res.status(502).end();
  } finally {
    clearTimeout(timer);
  }
}
