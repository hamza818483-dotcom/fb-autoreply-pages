export const runtime = "edge";

// Ported from the legacy root _worker.js's handleExportComments/extractPostId
// (same logic) — the dashboard (web/) is its own Next.js deployment and does
// not share that worker's routes, so this must exist here too for the
// Comment Collector feature to work at this domain.

const GRAPH = "https://graph.facebook.com/v21.0";
const SB_URL = "https://wbdyjpjbczfunyhhmtry.supabase.co";
const SB_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6IndiZHlqcGpiY3pmdW55aGhtdHJ5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA2OTI5ODAsImV4cCI6MjA5NjI2ODk4MH0.0WR1sgVsl_1XWZfSd0Pwoe6Uxp-2GMTksfseMn5aWjg";

function jsonResp(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Covers every FB post-link shape seen in practice. The one rule that
// matters for correctness (not just parsing): whenever a page/profile id is
// known from the URL, the result MUST be the composite "<pageId>_<postId>"
// id, never the bare postId alone — a bare numeric id is a legacy "status"
// object, and Graph API v2.4+ deprecated looking those up directly (error
// #12 "singular statuses API is deprecated for versions v2.4 and higher").
// Only genuinely page-less shapes (plain numeric id/pair pasted in, or a
// pathless query-string id) fall back to a bare id.
function extractPostIdSync(input: string | null | undefined): string | null {
  const s = (input || "").trim();
  if (!s) return null;

  // Already an id or composite id, pasted directly (no URL at all).
  if (/^\d+(_\d+)?$/.test(s)) return s;

  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }

  const path = u.pathname;
  const parts = path.split("/").filter(Boolean);

  // ?story_fbid=<postId>&id=<pageId>  (old permalink.php / mobile links)
  const storyFbid = u.searchParams.get("story_fbid");
  const idParam = u.searchParams.get("id");
  if (storyFbid && idParam) return `${idParam}_${storyFbid}`;

  // fbid=<id> alone (sharer.php, some photo/video links) with no page
  // context in the query — composite not knowable from the URL alone.
  const fbidParam = u.searchParams.get("fbid");

  // .../<pageId>/posts/<postId>/...   (also covers /pfbid.../ slug variants,
  // and groups: /groups/<groupId>/posts/<postId>/... — group id plays the
  // same role as page id here)
  let m = path.match(/^\/groups\/([^/]+)\/(?:permalink|posts)\/(\d+)/);
  if (m) return `${m[1]}_${m[2]}`;

  m = path.match(/^\/(\d+)\/posts\/(?:[^/]+\/)?(\d+)/);
  if (m) return `${m[1]}_${m[2]}`;

  // .../<pageUsername-or-id>/videos/<postId>/...
  // .../<pageUsername-or-id>/photos/.../<postId>/...
  // .../<pageUsername-or-id>/reel/<postId>/...
  // .../<pageUsername-or-id>/activity/<postId>/...
  // Username-form page ids (e.g. "atlas.edu.page") aren't usable as a Graph
  // object id component on their own, but the numeric id form is — and
  // that's the common case for pasted dashboard/page-admin links.
  m = path.match(/^\/([^/]+)\/(?:posts|videos|photos(?:\.php)?|reel|activity|notes)\/(?:[^/]+\/)?(\d+)/);
  if (m) {
    const owner = m[1];
    return /^\d+$/.test(owner) ? `${owner}_${m[2]}` : m[2];
  }

  // photo.php?fbid=<id>&id=<pageId>  / video.php?v=<id>&...
  if (fbidParam && idParam) return `${idParam}_${fbidParam}`;
  if (fbidParam) {
    const vParam = u.searchParams.get("v");
    void vParam;
    return fbidParam;
  }
  const vParam = u.searchParams.get("v");
  if (vParam && /^\d+$/.test(vParam)) {
    return idParam ? `${idParam}_${vParam}` : vParam;
  }

  // watch/?v=<videoId>  (fb.watch and facebook.com/watch)
  if (/^\/watch\/?$/.test(path)) {
    const v = u.searchParams.get("v");
    if (v) return v;
  }

  // Share links resolve via redirect-follow in extractPostId(), not here.
  if (/^\/share\/(p|v|r)\//.test(path)) return null;

  // story.php?story_fbid=...&id=...  already handled above via params.
  // permalink.php?story_fbid=...&id=...  same.

  // Generic .../<pageId>/<numericId> with no known keyword in between
  // (some older/odd permalink shapes) — still prefer composite form when
  // the leading segment is numeric.
  if (parts.length >= 2 && /^\d+$/.test(parts[0])) {
    const last = parts[parts.length - 1];
    if (/^\d+$/.test(last) && last !== parts[0]) return `${parts[0]}_${last}`;
  }

  // Last resort: any bare numeric path segment (no usable page context
  // found). This can hit the deprecated singular-status endpoint if that
  // segment really is a status id with no page prefix available — but it's
  // better than refusing the link outright, and most remaining shapes here
  // are pfbid-style single-token slugs FB already resolves without a page
  // prefix.
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^\d+$/.test(parts[i])) return parts[i];
    if (/^pfbid[0-9A-Za-z]+$/.test(parts[i])) return parts[i];
  }

  return null;
}

async function extractPostId(input: string | null | undefined): Promise<string | null> {
  const s = (input || "").trim();
  if (!s) return null;
  const direct = extractPostIdSync(s);
  if (direct) return direct;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (!/\/share\/(p|v|r)\//.test(u.pathname)) return null;
  try {
    let current = s;
    for (let hop = 0; hop < 5; hop++) {
      const res = await fetch(current, {
        method: "GET",
        redirect: "manual",
        headers: { "User-Agent": "facebookexternalhit/1.1" },
        signal: AbortSignal.timeout(10000),
      });
      const loc = res.headers.get("location");
      if (!loc) return extractPostIdSync(current);
      const resolved = new URL(loc, current).toString();
      const got = extractPostIdSync(resolved);
      if (got) return got;
      current = resolved;
    }
    return null;
  } catch {
    return null;
  }
}

// pfbid links carry no numeric post id, and Graph rejects the bare pfbid
// (and the bare profile id) with "(#12) singular statuses API is
// deprecated". The public post page's og:url/canonical ends with the real
// numeric post id (/<slug>/<postId>/), so resolve it from there and build
// the composite "<pageId>_<postId>" id Graph accepts. Verified live
// 2026-12-14: permalink_url does NOT contain the pfbid, so scanning the
// page's post list for it never matches.
async function resolvePfbidPostId(postUrl: string, pageId: string): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(postUrl);
  } catch {
    return null;
  }
  if (!/(^|\.)facebook\.com$/.test(u.hostname)) return null;
  try {
    const res = await fetch(u.toString(), {
      headers: { "User-Agent": "facebookexternalhit/1.1" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const m =
      html.match(/property="og:url"\s+content="[^"]*\/(\d+)\/?"/) ||
      html.match(/rel="canonical"\s+href="[^"]*\/(\d+)\/?"/);
    return m ? `${pageId}_${m[1]}` : null;
  } catch {
    return null;
  }
}

export async function POST(request: Request) {
  try {
    const { post_url, page_id, access_token: userAccessToken } = await request.json();
    if (!userAccessToken) return jsonResp({ error: "লগইন প্রয়োজন" }, 401);
    if (!page_id) return jsonResp({ error: "page_id প্রয়োজন" }, 400);

    const postId = await extractPostId(post_url);
    if (!postId) return jsonResp({ error: "পোস্ট লিংক/আইডি বুঝতে পারিনি" }, 400);

    const ownRes = await fetch(
      `${SB_URL}/rest/v1/fb_pages?page_id=eq.${encodeURIComponent(page_id)}&select=page_id,page_name,page_access_token`,
      {
        headers: {
          apikey: SB_KEY,
          Authorization: `Bearer ${userAccessToken}`,
        },
        signal: AbortSignal.timeout(10000),
      }
    );
    const ownRows = await ownRes.json();
    if (!ownRes.ok || !Array.isArray(ownRows) || ownRows.length === 0) {
      return jsonResp({ error: "এই পেজের অ্যাক্সেস নেই" }, 403);
    }
    const pageAccessToken = ownRows[0].page_access_token;
    const pageFbId = page_id; // this page's own FB page id — used to drop its auto-replies below

    let resolvedPostId = postId;
    if (String(postId).startsWith("pfbid")) {
      const resolved = await resolvePfbidPostId(post_url, page_id);
      if (!resolved) {
        return jsonResp({ error: "এই pfbid লিংক থেকে পোস্ট আইডি বের করা যায়নি — পোস্ট আইডি (pageid_postid) দিয়ে চেষ্টা করুন" }, 404);
      }
      resolvedPostId = resolved;
    }
    // Bare numeric id (username-form link): composite first (bare status
    // ids hit the deprecated singular endpoint), bare as fallback for
    // video/reel objects that only exist under their own id.
    const candidates = /^\d+$/.test(resolvedPostId)
      ? [`${page_id}_${resolvedPostId}`, resolvedPostId]
      : [resolvedPostId];

    const comments: { id: string; fromId: string | null; name: string | null; message: string; time: string; parentId: string | null }[] = [];
    let fbTotalCount: number | null = null;
    let guard = 0;
    let nextUrl: string | null = null;
    let firstData: any = null;
    for (const candidate of candidates) {
      const url = `${GRAPH}/${encodeURIComponent(candidate)}/comments?fields=id,from{id,name},message,created_time,parent{id}&filter=stream&order=chronological&limit=100&summary=true&access_token=${encodeURIComponent(pageAccessToken)}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
      const data: any = await r.json();
      if (r.ok) {
        resolvedPostId = candidate;
        firstData = data;
        break;
      }
      if (candidate === candidates[candidates.length - 1]) {
        return jsonResp({ error: `Facebook error: ${data?.error?.message || r.status}` }, 502);
      }
    }
    while (firstData || nextUrl) {
      guard++;
      if (guard > 100) break;
      const data: any = firstData || (await (await fetch(nextUrl!, { signal: AbortSignal.timeout(15000) })).json());
      firstData = null;
      if (data?.error) {
        return jsonResp({ error: `Facebook error: ${data.error.message}` }, 502);
      }
      if (fbTotalCount === null && data.summary && typeof data.summary.total_count === "number") {
        fbTotalCount = data.summary.total_count;
      }
      for (const c of data.data || []) {
        comments.push({
          id: c.id || "",
          fromId: c.from?.id || null,
          name: c.from?.name || null,
          message: (c.message || "").replace(/\r?\n/g, " ").trim(),
          time: c.created_time || "",
          parentId: c.parent?.id || null,
        });
      }
      nextUrl = data.paging?.next || null;
    }

    // Facebook can omit the author expansion on the comments edge.
    // Resolve missing authors directly by each Comment ID, using the same
    // Page Access Token that successfully reads the post comments.
    const authorLookup = async (commentId: string) => {
      try {
        const url = new URL(`${GRAPH}/${encodeURIComponent(commentId)}`);
        url.searchParams.set("fields", "id,from{id,name}");
        url.searchParams.set("access_token", pageAccessToken);
        const response = await fetch(url.toString(), { signal: AbortSignal.timeout(12000) });
        const body: any = await response.json();
        if (!response.ok) {
          console.warn("[export-comments] author lookup failed:", commentId, body?.error?.message);
          return null;
        }
        return body?.from || null;
      } catch (error: any) {
        console.warn("[export-comments] author lookup exception:", commentId, error?.message);
        return null;
      }
    };

    // Limit concurrent Graph API lookups to avoid bursts/rate limits.
    for (let i = 0; i < comments.length; i += 8) {
      const batch = comments.slice(i, i + 8);
      await Promise.all(batch.map(async (comment) => {
        if (comment.fromId && comment.name) return;
        if (!comment.id) return;
        const author = await authorLookup(comment.id);
        if (author?.id) comment.fromId = String(author.id);
        if (author?.name) comment.name = String(author.name);
      }));
    }

    // Graph hides `from` for many commenters (privacy), so names show as
    // Unknown. But the Page's own reply to a comment names the student
    // ("প্রিয় শিক্ষার্থী <name>, ...") and carries parent{id} pointing at
    // that comment — recover the real name from there. Verified live
    // 2026-12-14: 3 of 4 Unknown commenters recovered this way.
    // Primary name source: webhook-captured names (value.from.name stored
    // in commenter_names at comment time) — Graph hides `from` on reads,
    // so this is what guarantees every commenter's real name in the CSV.
    try {
      const barePost = String(resolvedPostId).split("_").pop();
      const nr = await fetch(
        `${SB_URL}/rest/v1/commenter_names?or=(post_id.eq.${encodeURIComponent(String(resolvedPostId))},post_id.eq.${encodeURIComponent(barePost || "")})&select=comment_id,from_id,from_name&limit=5000`,
        { headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` }, signal: AbortSignal.timeout(10000) }
      );
      const rows: any = await nr.json();
      if (Array.isArray(rows)) {
        const bySuffix = new Map<string, any>();
        for (const r of rows) bySuffix.set(String(r.comment_id).split("_").pop() || "", r);
        for (const c of comments) {
          const hit = bySuffix.get(String(c.id).split("_").pop() || "");
          if (hit?.from_name && !c.name) c.name = String(hit.from_name);
          if (hit?.from_id && !c.fromId) c.fromId = String(hit.from_id);
        }
      }
    } catch (e: any) {
      console.warn("[export-comments] commenter_names lookup failed:", e?.message);
    }

    const nameByParent = new Map<string, string>();
    for (const c of comments) {
      if (!c.parentId || !(pageFbId && c.fromId === String(pageFbId))) continue;
      const m = c.message.match(/প্রিয় শিক্ষার্থী\s+([^,，।!]+?)(?:[,，।!]|\s+(?:সঠিক|ভুল|তোমার|তুমি)|$)/) || c.message.match(/অভিনন্দন[,!]?\s+([^,，।!]+?)[,，।!]/);
      if (m && m[1].trim()) nameByParent.set(c.parentId, m[1].trim());
    }
    for (const c of comments) {
      if (!c.name && nameByParent.has(c.id)) c.name = nameByParent.get(c.id)!;
    }

    // Exclude comments made by the Page itself (for example its own replies).
    const realComments = comments.filter((comment) => {
      return !(pageFbId && comment.fromId === String(pageFbId));
    });

    // Group by Facebook user ID, not display name. Two different people can
    // share the same name; a missing ID is kept separate rather than guessed.
    const byCommenter = new Map<string, {
      commenterId: string;
      name: string;
      commentIds: string[];
      messages: string[];
    }>();

    for (const comment of realComments) {
      const commenterId = comment.fromId || "";
      const shortId = comment.id ? comment.id.split("_").pop() || comment.id : "?";
      const name = comment.name?.trim() || `Unknown user #${shortId}`;
      const key = commenterId ? `id:${commenterId}` : comment.name?.trim() ? `name:${comment.name.trim().toLowerCase()}` : `comment:${comment.id || shortId}`;

      if (!byCommenter.has(key)) {
        byCommenter.set(key, { commenterId, name, commentIds: [], messages: [] });
      }
      const entry = byCommenter.get(key)!;
      entry.commentIds.push(comment.id);
      entry.messages.push(comment.message);
      // Prefer the resolved name if a later comment for this same ID has it.
      if (comment.name?.trim()) entry.name = comment.name.trim();
    }

    const grouped = Array.from(byCommenter.values());
    grouped.sort((a, b) => b.messages.length - a.messages.length);
    const topCommenter = grouped[0] ? { name: grouped[0].name, count: grouped[0].messages.length } : null;

    const esc = (value: unknown) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    // CSV format (user, 2026-12-14): name,total_comments,comments first.
    // total_comments counts EVERY comment by the account (the same comment
    // posted many times counts each time); comments lists each UNIQUE
    // comment once, comma-separated. No commenter_id column (user
    // 2026-12-14); Random Winner still accepts old CSVs that have it.
    const csvLines = ["name,total_comments,comments"];
    for (const entry of grouped) {
      const uniqueComments = [...new Set(entry.messages.map((m) => m.trim()).filter(Boolean))];
      csvLines.push([
        esc(entry.name),
        esc(entry.messages.length),
        esc(uniqueComments.join(", ")),
      ].join(","));
    }
    const csv = csvLines.join("\n");

    return jsonResp({
      ok: true,
      post_id: resolvedPostId,
      total_comments: realComments.length,
      unique_commenters: grouped.length,
      commenters_with_id: grouped.filter((entry) => Boolean(entry.commenterId)).length,
      top_commenter: topCommenter,
      csv,
    });
  } catch (e: any) {
    console.error("[export-comments] error:", e.message);
    return jsonResp({ error: e.message || "অজানা সমস্যা" }, 500);
  }
}
