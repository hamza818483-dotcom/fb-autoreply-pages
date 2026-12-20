// Nayan APK resolver system on Cloudflare edge: no Render hop, no sleep,
// no concurrency lock. Extraction is just waiting on the resolver over
// HTTP, so edge isolates handle many at once. Render stays as fallback
// in the API routes if this throws.

export type ResolverMedia = {
  format_id: string; url: string; ext: string; quality: string;
  resolution: string; height: number | null; width: null;
  filesize: number | null; vcodec: string; acodec: string; source: string;
};
export type ResolverResult = {
  title: string; author: string | null; thumbnail: string | null;
  duration: number | null; platform: string; images: string[];
  medias: ResolverMedia[]; resolved_via: string;
};

const UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.43 Mobile Safari/537.36";
const API_BASES = ["https://nayan-video-downloader.vercel.app"];
const YT_BASE = "https://ytdownloader.tech";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const clean = (v: unknown): string => {
  if (v === null || v === undefined) return "";
  const t = String(v).trim();
  return ["null", "undefined"].includes(t.toLowerCase()) ? "" : t;
};
const thumb = (v: unknown): string | null => {
  const t = clean(v);
  return t && !t.includes("unsplash.com") ? t : null;
};

const HOST_PLATFORMS: Array<[string, string[]]> = [
  ["youtube", ["youtube.com", "youtu.be"]],
  ["tiktok", ["tiktok.com"]],
  ["terabox", ["terabox.com", "1024terabox.com", "1024tera.com", "teraboxapp.com"]],
  ["facebook", ["facebook.com", "fb.watch"]],
  ["instagram", ["instagram.com"]],
  ["twitter", ["twitter.com", "x.com"]],
  ["pinterest", ["pinterest.com", "pin.it"]],
  ["threads", ["threads.net", "threads.com"]],
  ["likee", ["likee.video", "likee.com"]],
];
export function detectPlatform(sourceUrl: string): string | null {
  let host = "";
  try { host = new URL(sourceUrl).hostname.toLowerCase().replace(/\.$/, ""); } catch { return null; }
  for (const [platform, domains] of HOST_PLATFORMS) {
    if (domains.some((d) => host === d || host.endsWith("." + d))) return platform;
  }
  return null;
}

function media(format_id: string, url: string, quality: string, ext = "mp4",
  filesize: number | null = null, height: number | null = null, audio = false): ResolverMedia {
  return { format_id, url, ext, quality, resolution: quality, height, width: null,
    filesize, vcodec: audio ? "none" : "unknown", acodec: audio ? ext : "unknown",
    source: "nayan_resolver_cf" };
}
function result(platform: string, title: unknown, medias: ResolverMedia[],
  thumbnail: string | null = null, author: unknown = null,
  duration: number | null = null, images: string[] = []): ResolverResult {
  return { title: clean(title).slice(0, 300) || "Video", author: clean(author) || null,
    thumbnail, duration, platform: platform === "twitter" ? "X" : platform[0].toUpperCase() + platform.slice(1),
    images, medias, resolved_via: "nayan_resolver_cf" };
}

// In-isolate cache + single-flight: prefetch, Fetch, preview and download
// proxy for the same link share one resolver call for 10 minutes.
const cache = new Map<string, { at: number; value: ResolverResult }>();
const inflight = new Map<string, Promise<ResolverResult>>();

async function getJson(url: string, timeoutMs = 30000): Promise<Record<string, unknown>> {
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json() as unknown;
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Resolver returned a non-object response.");
  return data as Record<string, unknown>;
}
async function getFromBases(pathAndQuery: string): Promise<Record<string, unknown>> {
  let last: unknown = null;
  for (const base of API_BASES) {
    try { return await getJson(`${base}${pathAndQuery}`); } catch (e) { last = e; }
  }
  throw new Error(`API host unreachable (${last instanceof Error ? last.message : last})`);
}
const innerOf = (data: Record<string, unknown>) =>
  (data.data && typeof data.data === "object" && !Array.isArray(data.data))
    ? data.data as Record<string, unknown> : data;

async function resolveGeneric(sourceUrl: string, platform: string): Promise<ResolverResult> {
  const data = await getFromBases(`/alldown?url=${encodeURIComponent(sourceUrl)}`);
  if (data.status === false) throw new Error(clean(data.error) || "Download link not found.");
  const inner = innerOf(data);
  let low = clean(inner.low), high = clean(inner.high);
  const single = clean(inner.video) || clean(inner.url) || clean(inner.download);
  high = high || single || low;
  low = low || single || high;
  if (!high && !low) throw new Error(clean(data.error) || "Download link not found - try another video.");
  const medias: ResolverMedia[] = [];
  if (high) medias.push(media(`${platform}-high`, high, "High"));
  if (low) medias.push(media(`${platform}-low`, low, "Low"));
  const dur = typeof inner.duration === "number" ? inner.duration : null;
  return result(platform, inner.title, medias, thumb(inner.thumbnail), inner.author, dur);
}

async function resolveTiktok(sourceUrl: string): Promise<ResolverResult> {
  let last: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await sleep(2000);
    try {
      const data = await getFromBases(`/tikdown?url=${encodeURIComponent(sourceUrl)}`);
      if (data.status === false) throw new Error(clean(data.error) || "TikTok response not received");
      const inner = innerOf(data);
      const video = clean(inner.video) || clean(inner.url) || clean(inner.download);
      const images: string[] = [];
      if (Array.isArray(inner.images)) {
        for (const item of inner.images) {
          const u = item && typeof item === "object"
            ? clean((item as Record<string, unknown>).url) || clean((item as Record<string, unknown>).image) || clean((item as Record<string, unknown>).src)
            : clean(item);
          if (u) images.push(u);
        }
      }
      if (!video && !images.length) throw new Error("TikTok response not received");
      const medias = video ? [media("tiktok-high", video, "High"), media("tiktok-low", video, "Low")] : [];
      return result("tiktok", inner.title, medias, thumb(inner.thumbnail), inner.author, null, images);
    } catch (e) { last = e; }
  }
  throw new Error(last instanceof Error ? last.message : "TikTok response not received");
}

async function resolveTerabox(sourceUrl: string): Promise<ResolverResult> {
  const data = await getFromBases(`/nayan/iterav3?url=${encodeURIComponent(sourceUrl)}`);
  const ok = data.success === true || clean(data.status).toLowerCase() === "ok" || Boolean(data.videos);
  if (!ok) throw new Error(clean(data.message) || clean(data.error) || "Terabox link not found");
  const medias: ResolverMedia[] = [], images: string[] = [];
  let firstTitle = "";
  const videos = Array.isArray(data.videos) ? data.videos : [];
  videos.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") return;
    const item = raw as Record<string, unknown>;
    const name = clean(item.name) || `TeraBox video ${index + 1}`;
    firstTitle = firstTitle || name;
    const t = thumb(item.thumbnail);
    if (t) images.push(t);
    const downloadUrl = clean(item.downloadUrl);
    const quality = clean(item.quality) || "Standard";
    const size = typeof item.size === "number" ? item.size : null;
    if (downloadUrl) medias.push(media(`terabox-${index}`, downloadUrl, quality, "mp4", size));
    const streams = item.fast_stream_url;
    if (streams && typeof streams === "object" && !Array.isArray(streams)) {
      for (const [q, u] of Object.entries(streams as Record<string, unknown>)) {
        const url = clean(u);
        if (url && url !== downloadUrl) medias.push(media(`terabox-${index}-stream-${clean(q)}`, url, `${name} (${clean(q)})`));
      }
    }
  });
  if (!medias.length) throw new Error("Terabox link not found");
  return result("terabox", firstTitle, medias, images[0] ?? null, null, null, images);
}

const YT_QUALITIES: Array<[number, string]> = [
  [2160, "2160p 4K"], [1440, "1440p 2K"], [1080, "1080p Full HD"], [720, "720p HD"],
  [480, "480p"], [360, "360p"], [240, "240p"], [144, "144p"],
];
function extractYouTubeId(sourceUrl: string): string | null {
  const m = sourceUrl.match(/(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/|\/live\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}
function findPrepared(data: Record<string, unknown>): Record<string, unknown> {
  if (Object.keys(data).some((k) => /^(video|audio|m4a):/.test(k))) return data;
  for (const value of Object.values(data)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const found = findPrepared(value as Record<string, unknown>);
      if (Object.keys(found).length) return found;
    }
  }
  return {};
}
function ytdlPick(prepared: Record<string, unknown>, key: string): string {
  const entry = prepared[key];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "";
  const e = entry as Record<string, unknown>;
  const status = clean(e.status).toLowerCase();
  if (status && status !== "ready") return "";
  for (const field of ["url", "saveUrl"]) {
    const url = clean(e[field]);
    if (url.startsWith("http")) return url;
  }
  const token = clean(e.token);
  return token ? `${YT_BASE}/api/file?token=${encodeURIComponent(token)}` : "";
}
async function resolveYouTubeOnce(sourceUrl: string): Promise<ResolverResult> {
  const videoId = extractYouTubeId(sourceUrl);
  if (!videoId) throw new Error("YouTube video ID could not be read from this link.");
  const res = await fetch(`${YT_BASE}/api/resolve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Accept: "*/*", "Accept-Language": "en-US,en;q=0.9",
      Origin: YT_BASE, Referer: `${YT_BASE}/download`, "User-Agent": UA,
      "sec-ch-ua": '"Not_A Brand";v="8", "Chromium";v="120", "Google Chrome";v="120"',
      "sec-ch-ua-mobile": "?1", "sec-ch-ua-platform": '"Android"',
      "sec-fetch-dest": "empty", "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin",
    },
    body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${videoId}` }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json() as Record<string, unknown>;
  const prepared = findPrepared(data);
  const medias: ResolverMedia[] = [];
  for (const [height, label] of YT_QUALITIES) {
    const url = ytdlPick(prepared, `video:${height}`);
    if (url) medias.push(media(`youtube-${height}`, url, label, "mp4", null, height));
  }
  const audioEntry = prepared["audio:140"];
  if (audioEntry && typeof audioEntry === "object" && !Array.isArray(audioEntry)) {
    const e = audioEntry as Record<string, unknown>;
    if (clean(e.status).toLowerCase() === "ready" && clean(e.token)) {
      const token = encodeURIComponent(clean(e.token));
      for (const bitrate of [320, 192, 128]) {
        medias.push(media(`youtube-mp3-${bitrate}`, `${YT_BASE}/api/mp3?token=${token}&bitrate=${bitrate}`,
          `MP3 ${bitrate}kbps`, "mp3", null, null, true));
      }
    }
  }
  const m4a = ytdlPick(prepared, "m4a:140");
  if (m4a) medias.push(media("youtube-m4a-128", m4a, "M4A 128kbps", "m4a", null, null, true));
  if (!medias.length) throw new Error("YouTube direct link not found");
  const nested = innerOf(data) === data ? {} : innerOf(data);
  const durationRaw = data.durationSeconds ?? data.duration ?? nested.durationSeconds;
  return result("youtube", data.title || nested.title || "YouTube Video", medias,
    thumb(data.thumbnail) || `https://i.ytimg.com/vi/${videoId}/sddefault.jpg`,
    data.author, typeof durationRaw === "number" ? durationRaw : null);
}
async function resolveYouTube(sourceUrl: string): Promise<ResolverResult> {
  let last: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try { return await resolveYouTubeOnce(sourceUrl); }
    catch (e) { last = e; if (attempt < 4) await sleep(attempt === 0 ? 1000 : 2000); }
  }
  throw new Error(last instanceof Error ? last.message : "YouTube direct link not found");
}

export async function resolveOnEdge(sourceUrl: string): Promise<ResolverResult> {
  const hit = cache.get(sourceUrl);
  if (hit && Date.now() - hit.at < 600000) return hit.value;
  const pending = inflight.get(sourceUrl);
  if (pending) return pending;
  const promise = (async () => {
    const platform = detectPlatform(sourceUrl);
    const value = platform === "tiktok" ? await resolveTiktok(sourceUrl)
      : platform === "youtube" ? await resolveYouTube(sourceUrl)
      : platform === "terabox" ? await resolveTerabox(sourceUrl)
      : await resolveGeneric(sourceUrl, platform || "generic");
    if (cache.size > 64) cache.clear();
    cache.set(sourceUrl, { at: Date.now(), value });
    return value;
  })();
  inflight.set(sourceUrl, promise);
  try { return await promise; } finally { inflight.delete(sourceUrl); }
}
