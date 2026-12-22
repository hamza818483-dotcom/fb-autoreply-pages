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

function allowedOrigin(request: Request): string | null {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  if (origin === new URL(request.url).origin) return origin;
  const allowed = (process.env.ATLAS_ALLOWED_ORIGINS || "").split(",").map((value) => value.trim()).filter(Boolean);
  return allowed.includes(origin) ? origin : null;
}
function corsHeaders(request: Request): Record<string, string> {
  const origin = allowedOrigin(request);
  return origin ? {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Range, If-Range",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified",
    "Vary": "Origin",
  } : {};
}
function error(request: Request, message: string, status = 400) {
  return new Response(JSON.stringify({ error: true, message, retryable: status >= 500 }), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...corsHeaders(request) },
  });
}
export async function OPTIONS(request: Request) {
  if (request.headers.get("Origin") && !allowedOrigin(request)) return new Response(null, { status: 403 });
  return new Response(null, { status: 204, headers: { ...corsHeaders(request), "Access-Control-Max-Age": "86400" } });
}

export async function GET(request: Request) {

  const sourceValue = new URL(request.url).searchParams.get("url");
  if (!sourceValue || sourceValue.length > 4096) return error(request, "Please provide a video URL.");
  let source: URL;
  try { source = new URL(sourceValue); } catch { return error(request, "The video URL is invalid."); }
  const sealMode = new URL(request.url).searchParams.get("seal") === "1";
  const hostLower = source.hostname.toLowerCase();
  const privateHost = hostLower === "localhost" || hostLower.endsWith(".local") || hostLower.endsWith(".internal")
    || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostLower) || hostLower.includes(":");
  if (!["http:", "https:"].includes(source.protocol) || source.username || source.password
      || (sealMode ? privateHost : !ALLOWED_HOSTS.has(hostLower))) {
    return error(request, "This video platform is not supported.");
  }

  try {
    // Edge resolver first (cached, instant); Render only as fallback.
    let data: { medias?: Array<{ url?: string; format_id?: string; vcodec?: string; ext?: string; height?: number | null }> };
    try {
      if (sealMode) throw new Error("seal");
      data = await resolveOnEdge(source.toString());
    } catch {
      const backend = process.env.RENDER_API_URL?.trim().replace(/\/+$/, "");
      const apiKey = process.env.SELF_API_KEY;
      if (!backend || !apiKey) return error(request, "Could not resolve this video.", 502);
      const lookup = sealMode
        ? await fetchWithRetry(new URL("/seal/resolve", backend).toString(), {
            method: "POST",
            headers: { "x-api-key": apiKey, "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify({ url: source.toString() }),
            signal: AbortSignal.timeout(110000),
          })
        : await fetchWithRetry((() => { const e = new URL("/extract", backend); e.searchParams.set("url", source.toString()); return e.toString(); })(), {
            headers: { "x-api-key": apiKey, "Accept": "application/json" },
            signal: AbortSignal.timeout(110000),
          });
      const body = await lookup.json().catch(() => ({})) as typeof data & { detail?: string };
      if (!lookup.ok) return error(request, typeof body.detail === "string" ? body.detail : "Could not resolve this video.", lookup.status);
      data = body;
    }

    const formatId = new URL(request.url).searchParams.get("format_id");
    if (formatId && !/^[A-Za-z0-9._+-]{1,80}$/.test(formatId)) return error(request, "The selected format is invalid.");
    const videoMedias = (data.medias || []).filter((item) => item.url && item.vcodec && item.vcodec !== "none");
    const selected = formatId
      ? (data.medias || []).find((item) => item.url && item.format_id === formatId)
      : videoMedias.find((item) => (item.height || 0) > 0 && (item.height || 0) <= 480) || videoMedias[videoMedias.length - 1];
    if (!selected?.url) return error(request, "The selected download format is no longer available. Fetch the link again.", 404);

    const range = request.headers.get("Range");
    const upstreamHeaders = new Headers();
    if (range && /^bytes=\d*-\d*(,\d*-\d*)*$/.test(range)) {
      upstreamHeaders.set("Range", range);
      const ifRange = request.headers.get("If-Range");
      if (ifRange) upstreamHeaders.set("If-Range", ifRange);
    }
    const media = await fetchWithRetry(selected.url, { headers: upstreamHeaders, redirect: "follow" });
    if (!(media.ok || media.status === 206) || !media.body) {
      return error(request, `Media host returned HTTP ${media.status}. Please retry; if it keeps failing, fetch the link again.`, 502);
    }

    const extension = (selected.ext || "mp4").toLowerCase().replace(/[^a-z0-9]/g, "") || "mp4";
    const requestedName = new URL(request.url).searchParams.get("filename") || "video";
    const cleanName = requestedName.normalize("NFKC").replace(/[\u0000-\u001f\u007f]/g, "").replace(/[\\\/:"*?<>|]/g, "").trim().slice(0, 100) || "video";
    const asciiName = cleanName.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_") || "video";
    const encodedName = encodeURIComponent(cleanName).replace(/['()]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    const fallbackType = extension === "webm" ? "video/webm"
      : extension === "m4a" ? "audio/mp4"
      : extension === "mp3" ? "audio/mpeg"
      : extension === "mp4" ? "video/mp4"
      : "application/octet-stream";
    const upstreamType = media.headers.get("Content-Type");
    const contentType = upstreamType && !upstreamType.toLowerCase().includes("application/octet-stream")
      ? upstreamType : fallbackType;
    const headers = new Headers({
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      "Content-Disposition": `${new URL(request.url).searchParams.get("inline") === "1" ? "inline" : "attachment"}; filename="${asciiName}.${extension}"; filename*=UTF-8''${encodedName}.${extension}`,
      ...corsHeaders(request),
    });
    for (const name of ["Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified"]) {
      const value = media.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(media.body, { status: media.status, headers });
  } catch {
    return error(request, "Could not fetch this video. It may be private, unavailable, or blocked by its platform.", 502);
  }
}
