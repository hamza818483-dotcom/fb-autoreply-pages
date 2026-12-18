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


// Transient-failure retry for official APIs only (oEmbed/Data API/Graph/
// Supabase): network errors, 429 and 5xx get up to 3 attempts with
// exponential backoff, honouring Retry-After (capped). Permanent 4xx
// (403 ownership, 404, bad token) are returned immediately.
async function fetchWithRetry(url: string, init: RequestInit = {}, attempts = 3): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(20000) });
      const transient = res.status === 429 || res.status >= 500;
      if (!transient || attempt === attempts - 1) return res;
      const retryAfter = Number(res.headers.get("retry-after"));
      const wait = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 5000)
        : 600 * 2 ** attempt;
      await new Promise((r) => setTimeout(r, wait));
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) throw error;
      await new Promise((r) => setTimeout(r, 600 * 2 ** attempt));
    }
  }
  throw lastError;
}
function graphErrorMessage(data: Record<string, any>, fallback: string): string {
  const code = data?.error?.code;
  if (code === 190) return "Facebook Page token-এর মেয়াদ শেষ — Page আবার connect করে চেষ্টা করুন।";
  if (code === 200 || code === 10 || code === 294) return "Page token-এ video পড়ার permission নেই — Page reconnect করে permission দিন।";
  if (code === 4 || code === 17 || code === 32 || code === 613) return "Facebook rate limit — কিছুক্ষণ পরে আবার চেষ্টা করুন।";
  return data?.error?.message || fallback;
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
  let body: { url?: unknown; mode?: unknown; page_id?: unknown; access_token?: unknown; action?: unknown };
  try { body = await request.json(); } catch { return json({ error: true, message: "Invalid request body." }, 400); }
  const isListAction = body.action === "list";
  if (!isListAction && (typeof body.url !== "string" || body.url.length > 4096)) {
    return json({ error: true, message: "Please provide a valid video URL." }, 400);
  }
  if (isListAction && body.mode !== "own") return json({ error: true, message: "List is only available in Own mode." }, 400);

  const mode = body.mode === undefined ? "own" : body.mode;
  if (mode !== "own" && mode !== "rapidapi") return json({ error: true, message: "Unknown downloader mode." }, 400);

  let source: URL | null = null;
  if (!isListAction) {
    try { source = new URL(body.url as string); } catch { return json({ error: true, message: "The video URL is invalid." }, 400); }
    if (!["http:", "https:"].includes(source.protocol) || !ALLOWED_HOSTS.has(source.hostname.toLowerCase())) {
      return json({ error: true, message: "This platform is not supported." }, 400);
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
          body: JSON.stringify({ url: source!.toString() }),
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

  // ---- Own mode: official access only ---------------------------------
  // Facebook: the signed-in user's own Page (verified through fb_pages RLS
  // + Graph `from.id` == page_id) via the official Graph API.
  // YouTube: ownership verified against OWN_YOUTUBE_CHANNEL_ID through the
  // official Data API; the file itself is downloaded by the owner in
  // YouTube Studio / Google Takeout (Data API grants no media download).
  // Other people's videos are refused in this mode.
  const host = source ? source.hostname.toLowerCase().replace(/^www\./, "") : "";
  const isYouTube = host.includes("youtube") || host === "youtu.be";
  const isFacebook = isListAction || host.includes("facebook") || host === "fb.watch";
  if (!isYouTube && !isFacebook) {
    return json({ error: true, message: "Own mode শুধু নিজের Facebook Page আর নিজের YouTube Channel-এর video-র জন্য।" }, 400, "OWN_OFFICIAL");
  }

  if (isYouTube && source) {
    const videoId = extractYouTubeId(source);
    if (!videoId) return json({ error: true, message: "YouTube video ID বোঝা যায়নি।" }, 400, "OWN_OFFICIAL");
    let title = "YouTube Video", author: string | undefined, thumbnail: string | undefined;
    try {
      const oe = await fetchWithRetry(`https://www.youtube.com/oembed?url=${encodeURIComponent(source.toString())}&format=json`, { signal: AbortSignal.timeout(10000) });
      if (oe.ok) { const d = await oe.json() as Record<string, unknown>; title = String(d.title || title); author = d.author_name as string; thumbnail = d.thumbnail_url as string; }
    } catch { /* preview is best-effort */ }
    const apiKey = process.env.YOUTUBE_API_KEY;
    const ownChannel = process.env.OWN_YOUTUBE_CHANNEL_ID;
    let verified = false;
    if (apiKey && ownChannel) {
      try {
        const r = await fetchWithRetry(`https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&id=${videoId}&key=${encodeURIComponent(apiKey)}`, { signal: AbortSignal.timeout(10000) });
        const d = await r.json() as { items?: Array<{ snippet?: { channelId?: string; title?: string; channelTitle?: string; thumbnails?: { high?: { url?: string } } } }> };
        const item = d.items?.[0];
        if (!item) return json({ error: true, message: "Video পাওয়া যায়নি (private/deleted হতে পারে)।" }, 404, "OWN_OFFICIAL");
        if (item.snippet?.channelId !== ownChannel) {
          return json({ error: true, message: "এটা আপনার channel-এর video না — Own mode-এ অন্যের video নামানো যাবে না।" }, 403, "OWN_OFFICIAL");
        }
        verified = true;
        title = item.snippet?.title || title; author = item.snippet?.channelTitle || author;
        thumbnail = item.snippet?.thumbnails?.high?.url || thumbnail;
      } catch { return json({ error: true, message: "YouTube ownership verify করা যায়নি — network/API সমস্যা হতে পারে, আবার চেষ্টা করুন।", retryable: true }, 502, "OWN_OFFICIAL"); }
    }
    return json({
      error: false, provider: "OWN_OFFICIAL", platform: "YouTube",
      ownership_verified: verified, download_supported: false,
      notice: verified
        ? "Ownership verified ✅ YouTube official download: Studio-তে video-র ⋮ menu → Download (সর্বোচ্চ 720p), original file Google Takeout-এ পাবেন।"
        : "Ownership verify হয়নি — Cloudflare Pages-এ YOUTUBE_API_KEY + OWN_YOUTUBE_CHANNEL_ID set করলে verify হবে। নিজের video Studio থেকেই download করা যাবে।",
      title, author, thumbnail, medias: [],
      actions: [
        { label: "YouTube Studio-তে খুলুন (Download)", url: `https://studio.youtube.com/video/${videoId}/edit` },
        { label: "Google Takeout (Original file)", url: "https://takeout.google.com/" },
        { label: "Video দেখুন", url: `https://www.youtube.com/watch?v=${videoId}` },
      ],
    }, 200, "OWN_OFFICIAL");
  }

  // Facebook own Page
  const pageId = typeof body.page_id === "string" ? body.page_id : "";
  const userToken = typeof body.access_token === "string" ? body.access_token : "";
  if (!pageId) return json({ error: true, message: "আগে উপরে আপনার Facebook Page select করুন।" }, 400, "OWN_OFFICIAL");
  if (!userToken) return json({ error: true, message: "লগইন প্রয়োজন।" }, 401, "OWN_OFFICIAL");
  const SB_URL = "https://wbdyjpjbczfunyhhmtry.supabase.co";
  const SB_PUBLISHABLE = "sb_publishable_aQq0-MD_7-rw8sLgAtbJFw_x49dHVmZ";
  const ownRes = await fetchWithRetry(
    `${SB_URL}/rest/v1/fb_pages?page_id=eq.${encodeURIComponent(pageId)}&select=page_id,page_name,page_access_token`,
    { headers: { apikey: SB_PUBLISHABLE, Authorization: `Bearer ${userToken}` }, signal: AbortSignal.timeout(10000) },
  ).catch(() => null);
  const ownRows = ownRes ? await ownRes.json().catch(() => []) : [];
  if (!ownRes?.ok || !Array.isArray(ownRows) || ownRows.length === 0) {
    return json({ error: true, message: "এই Page-এর access আপনার account-এ নেই।" }, 403, "OWN_OFFICIAL");
  }
  const pageToken = ownRows[0].page_access_token as string;
  const pageName = (ownRows[0].page_name as string) || "Your Page";
  const GRAPH = "https://graph.facebook.com/v21.0";
  const graphGet = async (path: string, fields: string, extra: Record<string,string> = {}) => {
    const u = new URL(`${GRAPH}/${path}`);
    u.searchParams.set("fields", fields);
    for (const [k,val] of Object.entries(extra)) u.searchParams.set(k, val);
    u.searchParams.set("access_token", pageToken);
    const r = await fetchWithRetry(u.toString());
    return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) as Record<string, any> };
  };

  if (isListAction) {
    const { ok, data } = await graphGet(`${encodeURIComponent(pageId)}/videos`, "id,title,description,picture,length,created_time,permalink_url", { limit: "25" });
    if (!ok) return json({ error: true, message: graphErrorMessage(data, "Page video list আনা যায়নি। Page token-এর permission check করুন।"), retryable: true }, 502, "OWN_OFFICIAL");
    const videos = (Array.isArray(data.data) ? data.data : []).map((v: any) => ({
      id: v.id, title: v.title || v.description || "Untitled video", thumbnail: v.picture,
      duration: v.length, created_time: v.created_time,
      url: v.permalink_url ? `https://www.facebook.com${v.permalink_url}` : `https://www.facebook.com/${pageId}/videos/${v.id}/`,
    }));
    return json({ error: false, provider: "OWN_OFFICIAL", platform: "Facebook", page_name: pageName, videos }, 200, "OWN_OFFICIAL");
  }

  const videoId = source ? await extractFacebookVideoId(source) : null;
  if (!videoId) return json({ error: true, message: "Facebook video ID বোঝা যায়নি — Page-এর video list থেকে বেছে নিন অথবা video link দিন।" }, 400, "OWN_OFFICIAL");
  const { ok, data: v } = await graphGet(encodeURIComponent(videoId), "id,title,description,source,picture,length,created_time,permalink_url,from{id,name},format");
  if (!ok) return json({ error: true, message: graphErrorMessage(v, "Graph API থেকে video আনা যায়নি।"), retryable: true }, 502, "OWN_OFFICIAL");
  if (String(v.from?.id || "") !== String(pageId)) {
    return json({ error: true, message: "এটা আপনার Page-এর video না — Own mode-এ অন্যের video নামানো যাবে না।" }, 403, "OWN_OFFICIAL");
  }
  const formats = Array.isArray(v.format) ? v.format : [];
  const qualities = formats.map((f: any) => f.filter || (f.height ? `${f.height}p` : null)).filter(Boolean);
  return json({
    error: false, provider: "OWN_OFFICIAL", platform: "Facebook",
    ownership_verified: true, download_supported: Boolean(v.source),
    notice: v.source ? undefined : "Graph API এই video-র direct source দেয়নি (permission/privacy কারণে হতে পারে) — Meta Business Suite থেকে download করুন।",
    title: v.title || v.description || "Facebook Video", author: pageName,
    thumbnail: v.picture, duration: v.length, qualities,
    medias: v.source ? [{ url: v.source, quality: qualities.length ? `Original (${qualities[qualities.length - 1]})` : "Original", extension: "mp4", type: "video" }] : [],
    actions: [
      { label: "Facebook-এ video দেখুন", url: v.permalink_url ? `https://www.facebook.com${v.permalink_url}` : `https://www.facebook.com/${pageId}/videos/${videoId}/` },
      { label: "Meta Business Suite", url: "https://business.facebook.com/latest/content" },
    ],
  }, 200, "OWN_OFFICIAL");
}

function extractYouTubeId(u: URL): string | null {
  if (u.hostname.replace(/^www\./, "") === "youtu.be") return u.pathname.split("/").filter(Boolean)[0] || null;
  const v = u.searchParams.get("v");
  if (v && /^[\w-]{11}$/.test(v)) return v;
  const m = u.pathname.match(/\/(?:shorts|live|embed)\/([\w-]{11})/);
  return m ? m[1] : null;
}

async function extractFacebookVideoId(u: URL): Promise<string | null> {
  const direct = facebookVideoIdFromUrl(u);
  if (direct) return direct;
  // fb.watch / share links: follow redirects manually to the canonical URL.
  try {
    let current = u.toString();
    for (let hop = 0; hop < 5; hop++) {
      const res = await fetch(current, { method: "GET", redirect: "manual", headers: { "User-Agent": "facebookexternalhit/1.1" }, signal: AbortSignal.timeout(10000) });
      const loc = res.headers.get("location");
      if (!loc) break;
      const resolved = new URL(loc, current);
      const got = facebookVideoIdFromUrl(resolved);
      if (got) return got;
      current = resolved.toString();
    }
  } catch { /* fall through */ }
  return null;
}

function facebookVideoIdFromUrl(u: URL): string | null {
  const v = u.searchParams.get("v");
  if (v && /^\d+$/.test(v)) return v;
  const m = u.pathname.match(/\/(?:videos|reel|reels)\/(?:[^/]+\/)?(\d+)/);
  return m ? m[1] : null;
}
