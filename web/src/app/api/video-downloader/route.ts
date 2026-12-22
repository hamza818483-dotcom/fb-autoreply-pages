import { resolveOnEdge } from "@/lib/video-resolver";

export const runtime = "edge";
export const dynamic = "force-dynamic";

const ALLOWED_HOSTS = new Set([
  "facebook.com", "www.facebook.com", "m.facebook.com", "fb.watch",
  "youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be",
  "instagram.com", "www.instagram.com",
  "tiktok.com", "www.tiktok.com", "vm.tiktok.com", "vt.tiktok.com",
  "twitter.com", "www.twitter.com", "x.com", "www.x.com",
  "pinterest.com", "www.pinterest.com", "pin.it",
  "terabox.com", "www.terabox.com", "1024terabox.com", "teraboxapp.com",
  "threads.net", "www.threads.net", "threads.com", "www.threads.com",
  "likee.video", "www.likee.video",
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


const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function fetchWithRetry(url: string, init: RequestInit, attempts = 3): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, init);
      if (![502, 503, 504].includes(res.status) || attempt === attempts) return res;
      const retryAfter = Number(res.headers.get("retry-after") || 0);
      await res.body?.cancel().catch(() => undefined);
      await sleep(Math.min(retryAfter > 0 ? retryAfter * 1000 : 600 * 2 ** (attempt - 1), 5000));
    } catch (error) {
      lastError = error;
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      if (timedOut || attempt === attempts) throw error;
      await sleep(600 * 2 ** (attempt - 1));
    }
  }
  throw lastError;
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
  if (mode !== "own" && mode !== "rapidapi" && mode !== "seal") return json({ error: true, message: "Unknown downloader mode." }, 400);

  let source: URL;
  try { source = new URL(body.url); } catch { return json({ error: true, message: "The video URL is invalid." }, 400); }
  const hostLower = source.hostname.toLowerCase();
  const privateHost = hostLower === "localhost" || hostLower.endsWith(".local") || hostLower.endsWith(".internal")
    || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostLower) || hostLower.includes(":");
  if (!["http:", "https:"].includes(source.protocol) || source.username || source.password
      || (mode === "seal" ? privateHost : !ALLOWED_HOSTS.has(hostLower))) {
    return json({ error: true, message: "This platform is not supported." }, 400);
  }

  if (mode === "seal") {
    const backend = process.env.RENDER_API_URL?.trim().replace(/\/+$/, "");
    const apiKey = process.env.SELF_API_KEY;
    if (!backend || !apiKey) return json({ error: true, message: "Seal Mode backend is not configured yet." }, 503, "SEAL");
    try {
      const upstream = await fetchWithRetry(new URL("/seal/resolve", backend).toString(), {
        method: "POST",
        headers: { "x-api-key": apiKey, "Content-Type": "application/json", "Accept": "application/json" },
        body: JSON.stringify({ url: source.toString() }),
        signal: AbortSignal.timeout(110000),
      });
      const data = await upstream.json().catch(() => ({})) as Record<string, unknown>;
      if (!upstream.ok) {
        return json({ error: true, message: typeof data.detail === "string" ? data.detail : "Seal Mode could not resolve this link.", retryable: upstream.status >= 500 }, upstream.status, "SEAL");
      }
      const formats = Array.isArray(data.formats) ? data.formats as Array<Record<string, unknown>> : [];
      if (!formats.length) return json({ error: true, message: "Seal Mode found no downloadable format for this link." }, 502, "SEAL");
      return json({
        error: false, provider: "SEAL", platform: typeof data.platform === "string" ? data.platform : "Seal Mode",
        download_supported: true,
        title: typeof data.title === "string" ? data.title : "Video Found",
        author: typeof data.author === "string" ? data.author : undefined,
        thumbnail: typeof data.thumbnail === "string" ? data.thumbnail : undefined,
        duration: typeof data.duration === "number" ? data.duration : undefined,
        resolved_via: "seal_yt_dlp", images: [],
        medias: formats.map((f) => ({
          url: f.url, quality: f.quality || f.label || "Standard", extension: f.ext || "mp4",
          type: f.has_video ? "video" : "audio",
          data_size: typeof f.filesize === "number" ? f.filesize : undefined,
          height: typeof f.height === "number" ? f.height : undefined,
          format_id: f.format_id,
        })),
      }, 200, "SEAL");
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return json({ error: true, retryable: true, message: timedOut ? "Seal Mode took too long. Please retry." : "Could not connect to Seal Mode backend. Please retry." }, 502, "SEAL");
    }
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

  // Cloudflare edge first (instant, no sleep, no concurrency limit);
  // Render backend only as fallback if the edge resolver fails.
  try {
    const data = await resolveOnEdge(source.toString());
    const host = source.hostname.toLowerCase().replace(/^www\./, "");
    const platform = host.includes("youtube") || host === "youtu.be" ? "YouTube"
      : host.includes("facebook") || host === "fb.watch" ? "Facebook"
      : host.includes("instagram") ? "Instagram"
      : host.includes("tiktok") ? "TikTok"
      : host.includes("terabox") ? "TeraBox"
      : host.includes("threads") ? "Threads"
      : host.includes("likee") ? "Likee"
      : host === "x.com" || host.includes("twitter.com") ? "X"
      : host === "pin.it" || host.includes("pinterest") ? "Pinterest" : "Social media";
    return json({
      error: false, provider: "NAYAN", platform, download_supported: true,
      title: data.title, author: data.author ?? undefined,
      thumbnail: data.thumbnail ?? undefined, duration: data.duration ?? undefined,
      source: data.platform, resolved_via: data.resolved_via, images: data.images,
      medias: data.medias.map((media) => ({
        url: media.url, quality: media.quality, extension: media.ext,
        type: media.vcodec !== "none" ? "video" : "audio",
        data_size: media.filesize ?? undefined, height: media.height ?? undefined,
        format_id: media.format_id,
      })),
    });
  } catch {
    // fall through to Render fallback below
  }
  const backend = process.env.RENDER_API_URL?.trim().replace(/\/+$/, "");
  const apiKey = process.env.SELF_API_KEY;
  if (!backend || !apiKey) return json({ error: true, message: "Video Saver backend is not configured yet." }, 503);

  try {
    const endpoint = new URL("/extract", backend);
    endpoint.searchParams.set("url", source.toString());
    const upstream = await fetchWithRetry(endpoint.toString(), {
      headers: { "x-api-key": apiKey, "Accept": "application/json" },
      signal: AbortSignal.timeout(110000),
    });
    const data = await upstream.json().catch(() => ({})) as Record<string, unknown>;
    if (!upstream.ok) {
      const detail = data.detail;
      if (detail && typeof detail === "object" && !Array.isArray(detail)) {
        const detailRecord = detail as Record<string, unknown>;
        return json({
          error: true,
          message: typeof detailRecord.message === "string" ? detailRecord.message : "Video extraction failed.",
          diagnostic: {
            code: typeof detailRecord.code === "string" ? detailRecord.code : "UPSTREAM_ERROR",
            stage: typeof detailRecord.stage === "string" ? detailRecord.stage : "Render backend",
            cause: typeof detailRecord.cause === "string" ? detailRecord.cause : "No additional cause was provided.",
            hint: typeof detailRecord.hint === "string" ? detailRecord.hint : "Retry the request.",
            upstreamStatus: upstream.status,
          },
        }, upstream.status);
      }
      return json({
        error: true,
        message: typeof detail === "string" ? detail : "Video extraction failed. Please retry.",
        diagnostic: { code: "UPSTREAM_ERROR", stage: "Render backend", cause: "Backend returned an error without diagnostic details.", upstreamStatus: upstream.status },
      }, upstream.status);
    }

    const medias = Array.isArray(data.medias) ? data.medias as Array<Record<string, unknown>> : [];
    const host = source.hostname.toLowerCase().replace(/^www\\./, "");
    const platform = host.includes("youtube") || host === "youtu.be" ? "YouTube"
      : host.includes("facebook") || host === "fb.watch" ? "Facebook"
      : host.includes("instagram") ? "Instagram"
      : host.includes("tiktok") ? "TikTok"
      : host.includes("terabox") ? "TeraBox"
      : host.includes("threads") ? "Threads"
      : host.includes("likee") ? "Likee"
      : host === "x.com" || host.includes("twitter.com") ? "X"
      : host === "pin.it" || host.includes("pinterest") ? "Pinterest" : "Social media";
    return json({
      error: false,
      provider: "NAYAN",
      platform,
      download_supported: true,
      title: typeof data.title === "string" ? data.title : "Video Found",
      author: typeof data.author === "string" ? data.author : undefined,
      thumbnail: typeof data.thumbnail === "string" ? data.thumbnail : undefined,
      duration: typeof data.duration === "number" ? data.duration : undefined,
      source: typeof data.platform === "string" ? data.platform : undefined,
      resolved_via: typeof data.resolved_via === "string" ? data.resolved_via : undefined,
      images: Array.isArray(data.images) ? data.images.filter((i): i is string => typeof i === "string") : [],
      medias: medias.map((media) => ({
        url: media.url,
        quality: media.quality || media.resolution || "Standard",
        extension: media.ext || "mp4",
        type: media.vcodec && media.vcodec !== "none" ? "video" : "audio",
        data_size: media.filesize,
        height: typeof media.height === "number" ? media.height : undefined,
        format_id: media.format_id,
      })),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    const cause = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 500) : "Unknown network error";
    return json({
      error: true,
      message: timedOut ? "The video service took too long to respond. Please retry." : "Could not connect to the video service. Please retry.", retryable: true,
      diagnostic: {
        code: timedOut ? "RENDER_REQUEST_TIMEOUT" : "RENDER_CONNECTION_FAILED",
        stage: "Cloudflare → Render connection",
        cause,
        hint: timedOut ? "Render may be waking up or the source extraction exceeded the 110-second limit." : "Check Render service status, RENDER_API_URL, and Cloudflare-to-Render connectivity.",
      },
    }, 502);
  }
}

// Warm-up ping: the Video Saver page calls this on open so the Render
// backend wakes from free-tier sleep before the user pastes a link,
// matching the APK's always-ready feel.
export async function GET() {
  const backend = process.env.RENDER_API_URL?.trim().replace(/\/+$/, "");
  if (!backend) return json({ ok: false, configured: false }, 503);
  try {
    const res = await fetch(new URL("/health", backend), { signal: AbortSignal.timeout(60000) });
    const data = await res.json().catch(() => ({}));
    return json({ ok: res.ok, configured: true, release: data.release ?? null });
  } catch {
    return json({ ok: false, configured: true }, 502);
  }
}
