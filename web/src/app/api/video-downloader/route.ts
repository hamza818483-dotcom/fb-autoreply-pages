export const runtime = "edge";
export const dynamic = "force-dynamic";

const ALLOWED_HOSTS = new Set([
  "facebook.com", "www.facebook.com", "m.facebook.com", "fb.watch",
  "youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be",
  "instagram.com", "www.instagram.com",
  "tiktok.com", "www.tiktok.com", "vm.tiktok.com", "vt.tiktok.com",
  "twitter.com", "www.twitter.com", "x.com", "www.x.com",
  "pinterest.com", "www.pinterest.com", "pin.it",
]);

function json(data: unknown, status = 200, provider = "SELF_HOSTED", extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Video-Provider": provider, ...extraHeaders },
  });
}

const QUOTA_HEADERS = ["x-ratelimit-requests-limit", "x-ratelimit-requests-remaining", "x-ratelimit-requests-reset"];
function extractQuotaHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of QUOTA_HEADERS) {
    const value = headers.get(name);
    if (value !== null) result[name] = value;
  }
  return result;
}

type RapidProvider = { host: string; keys: string[] };
function parseRapidKeys(raw: string | undefined): string[] {
  return (raw || "").split(",").map((key) => key.trim()).filter(Boolean);
}
function getRapidProviders(): RapidProvider[] {
  const providers: RapidProvider[] = [];
  const primary = parseRapidKeys(process.env.RAPIDAPI_KEY);
  if (primary.length) providers.push({ host: "social-download-all-in-one.p.rapidapi.com", keys: primary });
  const zm = parseRapidKeys(process.env.RAPIDAPI_KEY_ZM);
  if (zm.length) providers.push({ host: "zm-api.p.rapidapi.com", keys: zm });
  return providers;
}

export async function POST(request: Request) {
  let body: { url?: unknown; mode?: unknown };
  try { body = await request.json(); } catch { return json({ error: true, message: "Invalid request body." }, 400); }
  if (typeof body.url !== "string" || body.url.length > 4096) {
    return json({ error: true, message: "Please provide a valid video URL." }, 400);
  }

  const mode = body.mode === undefined ? "own" : body.mode;
  if (mode !== "own" && mode !== "rapidapi") return json({ error: true, message: "Unknown downloader mode." }, 400);

  let source: URL;
  try { source = new URL(body.url); } catch { return json({ error: true, message: "The video URL is invalid." }, 400); }
  if (!["http:", "https:"].includes(source.protocol) || !ALLOWED_HOSTS.has(source.hostname.toLowerCase())) {
    return json({ error: true, message: "This platform is not supported." }, 400);
  }

  if (mode === "rapidapi") {
    const providers = getRapidProviders();
    if (providers.length === 0) {
      return json({ error: true, message: "ReditApi is not configured. Cloudflare Pages needs RAPIDAPI_KEY or RAPIDAPI_KEY_ZM." }, 503, "RAPIDAPI");
    }

    const attempts = providers.flatMap((provider) => provider.keys.map((key) => ({ host: provider.host, key })));
    let lastQuota: Record<string, string> = {};
    for (let index = 0; index < attempts.length; index++) {
      const { host, key } = attempts[index];
      const lastAttempt = index === attempts.length - 1;
      try {
        const upstream = await fetch(`https://${host}/v1/social/autolink`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-RapidAPI-Host": host,
            "X-RapidAPI-Key": key,
          },
          body: JSON.stringify({ url: source.toString() }),
          signal: AbortSignal.timeout(110000),
        });
        const quota = extractQuotaHeaders(upstream.headers);
        lastQuota = quota;
        // Keep the previous multi-key/provider fallback: retry 429/403 with the next configured key.
        if ((upstream.status === 429 || upstream.status === 403) && !lastAttempt) continue;

        const raw = await upstream.text();
        let data: unknown;
        try { data = JSON.parse(raw); } catch {
          return json({ error: true, message: "ReditApi returned an invalid response." }, 502, "RAPIDAPI", quota);
        }
        if (!upstream.ok) {
          const message = data && typeof data === "object" && "message" in data && typeof (data as {message?:unknown}).message === "string"
            ? (data as {message:string}).message : `ReditApi request failed (HTTP ${upstream.status}).`;
          return json({ error: true, message }, upstream.status, "RAPIDAPI", quota);
        }
        if (!data || typeof data !== "object" || !Array.isArray((data as {medias?:unknown}).medias)) {
          return json({ error: true, message: "ReditApi response did not contain downloadable media." }, 502, "RAPIDAPI", quota);
        }
        return json({ ...(data as Record<string, unknown>), provider: "RAPIDAPI" }, 200, "RAPIDAPI", quota);
      } catch (error) {
        const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        if (!lastAttempt) continue;
        return json({ error: true, message: timedOut ? "ReditApi request timed out." : "Could not connect to ReditApi." }, 502, "RAPIDAPI", lastQuota);
      }
    }
    return json({ error: true, message: "All configured ReditApi keys/providers failed or exhausted quota." }, 502, "RAPIDAPI", lastQuota);
  }

  const host = source.hostname.toLowerCase().replace(/^www\./, "");
  const isYouTube = host.includes("youtube") || host === "youtu.be";
  const isFacebook = host.includes("facebook") || host === "fb.watch";

  if (isYouTube) return handleYouTube(source.toString());
  if (isFacebook) return handleFacebook(source.toString());

  return json({ error: true, message: "This platform is not supported in Own mode yet." }, 400);
}

/* ----------------------------------------------------------------------
 * YouTube — resolves via the same external resolver pattern Nayan
 * Downloader's APK uses (ytdownloader.tech: resolve → file/mp3 by token).
 * ------------------------------------------------------------------- */
async function handleYouTube(videoUrl: string) {
  try {
    const resolveRes = await fetch("https://ytdownloader.tech/api/resolve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: videoUrl }),
      signal: AbortSignal.timeout(60000),
    });
    const raw = await resolveRes.text();
    let data: Record<string, unknown>;
    try { data = JSON.parse(raw); } catch {
      return json({ error: true, message: "YouTube resolver returned an invalid response." }, 502);
    }
    if (!resolveRes.ok) {
      return json({ error: true, message: typeof data.message === "string" ? data.message : "YouTube resolve failed." }, resolveRes.status);
    }

    const formats = Array.isArray(data.formats) ? data.formats as Array<Record<string, unknown>> : [];
    const token = typeof data.token === "string" ? data.token : undefined;
    // APK system: oEmbed for title/author/thumbnail fallback.
    let oembed: Record<string, unknown> = {};
    try {
      const oe = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`, { signal: AbortSignal.timeout(15000) });
      if (oe.ok) oembed = await oe.json() as Record<string, unknown>;
    } catch {}
    const seen = new Set<string>();
    const medias = formats.map((f) => ({
      url: typeof f.url === "string" ? f.url : (token ? `https://ytdownloader.tech/api/file?token=${token}` : ""),
      quality: typeof f.qualityLabel === "string" ? f.qualityLabel : (typeof f.quality === "string" ? f.quality : (typeof f.height === "number" ? `${f.height}p` : "Standard")),
      extension: typeof f.container === "string" ? f.container : "mp4",
      type: "video",
      data_size: typeof f.contentLength === "number" ? f.contentLength : (typeof f.filesize === "number" ? f.filesize : undefined),
    })).filter((m) => m.url && !seen.has(m.quality + m.extension) && seen.add(m.quality + m.extension))
      .sort((a, b) => (parseInt(b.quality) || 0) - (parseInt(a.quality) || 0));

    if (token) {
      medias.push({
        url: `https://ytdownloader.tech/api/mp3?token=${token}`,
        quality: "MP3 Audio",
        extension: "mp3",
        type: "audio",
        data_size: undefined,
      });
    }

    return json({
      error: false,
      provider: "SELF_HOSTED",
      platform: "YouTube",
      download_supported: true,
      title: typeof data.title === "string" ? data.title : (typeof oembed.title === "string" ? oembed.title : "Video Found"),
      author: typeof data.author === "string" ? data.author : (typeof oembed.author_name === "string" ? oembed.author_name : undefined),
      thumbnail: typeof data.thumbnail === "string" ? data.thumbnail : (typeof oembed.thumbnail_url === "string" ? oembed.thumbnail_url : undefined),
      duration: typeof data.duration === "number" ? data.duration : undefined,
      medias,
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return json({
      error: true,
      message: timedOut ? "YouTube resolver timed out." : "Could not connect to the YouTube resolver.",
    }, 502);
  }
}

/* ----------------------------------------------------------------------
 * Facebook — scrapes the public mobile video page for the embedded
 * playable mp4 URLs, same technique Nayan Downloader's APK uses
 * (browser_native_hd_url / browser_native_sd_url or hd_src / sd_src).
 * ------------------------------------------------------------------- */
async function handleFacebook(videoUrl: string) {
  try {
    const mobileUrl = videoUrl.replace("www.facebook.com", "m.facebook.com").replace("fb.watch", "m.facebook.com");
    const pageRes = await fetch(mobileUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/112.0 Mobile Safari/537.36",
      },
      signal: AbortSignal.timeout(60000),
      redirect: "follow",
    });
    const html = await pageRes.text();

    const extract = (pattern: RegExp) => {
      const m = html.match(pattern);
      if (!m) return null;
      try { return JSON.parse(`"${m[1].replace(/"/g, '\\"')}"`).replace(/&amp;/g, "&"); }
      catch { return m[1].replace(/\\\//g, "/").replace(/&amp;/g, "&"); }
    };
    const hd = extract(/"browser_native_hd_url":"([^"]+)"/) || extract(/"playable_url_quality_hd":"([^"]+)"/) || extract(/hd_src:"([^"]+)"/);
    const sd = extract(/"browser_native_sd_url":"([^"]+)"/) || extract(/"playable_url":"([^"]+)"/) || extract(/sd_src:"([^"]+)"/);

    if (!hd && !sd) {
      return json({
        error: true,
        message: "Could not extract this Facebook video — the link may be private, a Reel, or Facebook changed its page structure.",
      }, 422);
    }

    const titleMatch = html.match(/property="og:title" content="([^"]+)"/) || html.match(/<title>(.*?)<\/title>/);
    const thumbMatch = html.match(/property="og:image" content="([^"]+)"/);
    const medias = [
      hd ? { url: hd, quality: "HD", extension: "mp4", type: "video" as const, data_size: undefined } : null,
      sd ? { url: sd, quality: "SD", extension: "mp4", type: "video" as const, data_size: undefined } : null,
    ].filter(Boolean);

    return json({
      error: false,
      provider: "SELF_HOSTED",
      platform: "Facebook",
      download_supported: true,
      title: titleMatch ? titleMatch[1].replace(/&amp;/g, "&") : "Video Found",
      thumbnail: thumbMatch ? thumbMatch[1].replace(/&amp;/g, "&") : undefined,
      medias,
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return json({
      error: true,
      message: timedOut ? "Facebook page fetch timed out." : "Could not fetch the Facebook video page.",
    }, 502);
  }
}
