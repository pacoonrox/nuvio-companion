import { Readable } from "node:stream";
import { spawn } from "node:child_process";
import crypto from "node:crypto";

// Short-URL token store + lookahead remux cache for Tizen 5.0 AVPlay 4K
const tsTokenStore = new Map();
const initBufCache = new Map();
const tsRemuxCache = new Map(); // tokenId -> { promise: Promise<Buffer>, ts: number }
const MAX_REMUX_CACHE = 6;

function putTsToken(entry) {
  if (tsTokenStore.size > 6000) {
    const firstKey = tsTokenStore.keys().next().value;
    if (firstKey) tsTokenStore.delete(firstKey);
  }
  const id = crypto.randomBytes(6).toString("base64url");
  tsTokenStore.set(id, { ...entry, ts: Date.now() });
  return id;
}

function getTsToken(id) {
  const entry = tsTokenStore.get(id);
  if (!entry) return null;
  if (Date.now() - entry.ts > 45 * 60 * 1000) {
    tsTokenStore.delete(id);
    return null;
  }
  return entry;
}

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
  { proxyBaseUrl = "", segProxyBaseUrl = "", tsProxyBaseUrl = "", referer = "", origin = "", proxyAllSegments = false, remuxTs = false } = {}
) {
  const lines = String(playlistText || "").split(/\r?\n/);
  let fmp4InitUrl = "";
  for (const l of lines) {
    const t = l.trim();
    if (t.startsWith("#EXT-X-MAP:")) {
      const m = t.match(/URI="([^"]+)"/);
      if (m) fmp4InitUrl = resolveUrl(playlistUrl, m[1]);
      break;
    }
  }
  const hasFmp4Map = !!fmp4InitUrl;
  const doRemuxTs = !!(remuxTs && tsProxyBaseUrl && hasFmp4Map);
  const out = [];
  let skippingAdSegment = false;
  let inAdDiscontinuity = false;

  const wrapVariant = (absUrl) => {
    if (!proxyBaseUrl) return absUrl;
    if (remuxTs) {
      const id = putTsToken({ kind: "hls", url: absUrl, referer, origin, remuxTs: true });
      return `${proxyBaseUrl}/v-${id}.m3u8`;
    }
    const params = new URLSearchParams({ url: absUrl });
    if (referer) params.set("referer", referer);
    if (origin) params.set("origin", origin);
    if (proxyAllSegments) params.set("cors", "1");
    const base = proxyBaseUrl.endsWith(".m3u8") ? proxyBaseUrl : `${proxyBaseUrl}/index.m3u8`;
    return `${base}?${params.toString()}`;
  };

  const tsSegmentIds = [];
  const wrapTsSegment = (absUrl) => {
    const id = putTsToken({ kind: "seg", initUrl: fmp4InitUrl, url: absUrl, referer, origin, nextIds: [] });
    // Link previous 2 segments to this one for 2-segment lookahead pre-remuxing!
    const prev1 = tsSegmentIds[tsSegmentIds.length - 1];
    const prev2 = tsSegmentIds[tsSegmentIds.length - 2];
    if (prev1 && tsTokenStore.has(prev1)) tsTokenStore.get(prev1).nextIds.push(id);
    if (prev2 && tsTokenStore.has(prev2)) tsTokenStore.get(prev2).nextIds.push(id);
    tsSegmentIds.push(id);
    return `${tsProxyBaseUrl}/${id}.ts`;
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
      if (doRemuxTs && trimmed.startsWith("#EXT-X-MAP:")) {
        // MPEG-TS segments include SPS/PPS inline; omit fMP4 init map
        continue;
      }
      if (doRemuxTs && trimmed.startsWith("#EXT-X-VERSION:")) {
        out.push("#EXT-X-VERSION:3");
        continue;
      }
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
    } else if (doRemuxTs) {
      out.push(wrapTsSegment(absUrl));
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
  let targetUrl = String(req.query.url || "").trim();
  let referer = String(req.query.referer || "").trim();
  let origin = String(req.query.origin || "").trim();
  let remuxTs = String(req.query.ts || "") === "1";

  // Resolve short-token child playlist URLs (/proxy/hls/v-<id>.m3u8)
  const fname = String(req.params.filename || "");
  if (!targetUrl && fname.startsWith("v-") && fname.endsWith(".m3u8")) {
    const tok = getTsToken(fname.slice(2, -5));
    if (!tok) return res.status(410).send("Expired playlist token");
    targetUrl = tok.url;
    referer = tok.referer || "";
    origin = tok.origin || "";
    remuxTs = !!tok.remuxTs;
  }

  if (!/^https?:\/\//i.test(targetUrl)) {
    return res.status(400).send("Invalid url parameter");
  }
  if (isAdUrl(targetUrl)) {
    return res.status(204).end();
  }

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
    const tsProxyBaseUrl = `${req.protocol}://${hostHeader}/proxy/seg-ts`;
    const proxyAllSegments = String(req.query.cors || "") === "1";
    const cleaned = cleanHlsPlaylist(text, upstream.url || targetUrl, {
      proxyBaseUrl,
      segProxyBaseUrl,
      tsProxyBaseUrl,
      referer,
      origin,
      proxyAllSegments,
      remuxTs,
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

async function fetchBufferWithHeaders(url, headers, signal) {
  const resp = await fetch(url, { method: "GET", redirect: "follow", signal, headers });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return Buffer.from(await resp.arrayBuffer());
}

async function remuxTokenToTsBuffer(tokenId) {
  const cached = tsRemuxCache.get(tokenId);
  if (cached) return cached.promise;

  const tok = getTsToken(tokenId);
  if (!tok || !tok.initUrl || !tok.url) throw new Error("Expired segment token");

  const promise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25_000);
    try {
      const headers = { "User-Agent": USER_AGENT, Accept: "*/*" };
      if (tok.referer) headers.Referer = tok.referer;
      if (tok.origin) headers.Origin = tok.origin;

      let initEntry = initBufCache.get(tok.initUrl);
      let initBuf = initEntry && (Date.now() - initEntry.ts < 10 * 60 * 1000) ? initEntry.buf : null;
      const [resolvedInit, segBuf] = await Promise.all([
        initBuf ? Promise.resolve(initBuf) : fetchBufferWithHeaders(tok.initUrl, headers, controller.signal),
        fetchBufferWithHeaders(tok.url, headers, controller.signal),
      ]);
      if (!initBuf) {
        if (initBufCache.size > 200) initBufCache.clear();
        initBufCache.set(tok.initUrl, { buf: resolvedInit, ts: Date.now() });
      }

      const combined = Buffer.concat([resolvedInit, segBuf]);
      return await new Promise((resolve, reject) => {
        const ff = spawn("ffmpeg", [
          "-hide_banner",
          "-loglevel", "error",
          "-f", "mp4",
          "-i", "pipe:0",
          "-c", "copy",
          "-bsf:v", "h264_mp4toannexb",
          "-f", "mpegts",
          "-mpegts_copyts", "1",
          "pipe:1",
        ], { stdio: ["pipe", "pipe", "pipe"] });

        const chunks = [];
        ff.stdout.on("data", (c) => chunks.push(c));
        ff.on("error", reject);
        ff.on("close", (code) => {
          if (code === 0 && chunks.length > 0) resolve(Buffer.concat(chunks));
          else reject(new Error(`ffmpeg exit ${code}`));
        });
        ff.stdin.on("error", () => {});
        ff.stdin.end(combined);
      });
    } finally {
      clearTimeout(timer);
    }
  })();

  if (tsRemuxCache.size >= MAX_REMUX_CACHE) {
    const oldestKey = tsRemuxCache.keys().next().value;
    if (oldestKey) tsRemuxCache.delete(oldestKey);
  }
  tsRemuxCache.set(tokenId, { promise, ts: Date.now() });
  promise.catch(() => {
    tsRemuxCache.delete(tokenId);
  });
  return promise;
}

/**
 * Lossless fMP4 (init.mp4 + seg.m4s) -> MPEG-TS (.ts) remux for Samsung Tizen 5.0 AVPlay 4K.
 * Uses ffmpeg -c copy + 2-segment lookahead pre-remux cache so every next 4K segment serves in ~8ms!
 */
export async function handleTsRemuxSegmentRequest(req, res) {
  const rawName = String(req.params.filename || "");
  const tokenId = rawName.endsWith(".ts") ? rawName.slice(0, -3) : rawName;
  const tok = getTsToken(tokenId);
  if (!tok || !tok.initUrl || !tok.url) {
    return res.status(410).end();
  }

  // Kick off background lookahead pre-remux for the next 2 segments immediately!
  if (Array.isArray(tok.nextIds)) {
    for (const nextId of tok.nextIds.slice(0, 2)) {
      if (!tsRemuxCache.has(nextId)) {
        remuxTokenToTsBuffer(nextId).catch(() => {});
      }
    }
  }

  try {
    const tsBuf = await remuxTokenToTsBuffer(tokenId);
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Content-Length", String(tsBuf.length));
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.end(tsBuf);
  } catch (err) {
    if (!res.headersSent) res.status(502).send(String(err?.message || err));
  }
}
