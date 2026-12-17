export const runtime = "edge";

const GRAPH = "https://graph.facebook.com/v21.0";
const SB_URL = "https://wbdyjpjbczfunyhhmtry.supabase.co";
const SB_KEY = "sb_publishable_aQq0-MD_7-rw8sLgAtbJFw_x49dHVmZ";

function dbKey(): string {
  return process.env.SUPABASE_SERVICE_ROLE_KEY || SB_KEY;
}
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

// Admin Confirm Ban / Dismiss for pending offenders (no auto-block).
export async function POST(request: Request) {
  try {
    const auth = request.headers.get("authorization") || "";
    const accessToken = auth.replace(/^Bearer\s+/i, "").trim();
    if (!accessToken) return json({ error: "Please sign in again" }, 401);
    const body: any = await request.json().catch(() => ({}));
    const pageId = String(body.page_id || "");
    const userId = String(body.user_id || "");
    const action = String(body.action || "");
    if (!pageId || !userId || !["confirm", "dismiss"].includes(action)) return json({ error: "page_id, user_id, action required" }, 400);

    const userRes = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${accessToken}` } });
    if (!userRes.ok) return json({ error: "Your session has expired. Please sign in again." }, 401);

    // caller must have access to this page (RLS-filtered read)
    const pageRes = await fetch(`${SB_URL}/rest/v1/fb_pages?page_id=eq.${encodeURIComponent(pageId)}&select=page_id`, {
      headers: { apikey: SB_KEY, Authorization: `Bearer ${accessToken}` },
    });
    const pages = await pageRes.json();
    if (!pageRes.ok || !Array.isArray(pages) || pages.length === 0) return json({ error: "You do not have access to this Facebook Page" }, 403);

    const svc = { apikey: dbKey(), Authorization: `Bearer ${dbKey()}`, "Content-Type": "application/json" };
    const offenderUrl = `${SB_URL}/rest/v1/banned_offenders?page_id=eq.${encodeURIComponent(pageId)}&user_id=eq.${encodeURIComponent(userId)}`;

    if (action === "dismiss") {
      const r = await fetch(offenderUrl, { method: "PATCH", headers: svc, body: JSON.stringify({ ban_status: "dismissed", updated_at: new Date().toISOString() }) });
      if (!r.ok) return json({ error: "Dismiss save failed" }, 500);
      return json({ ok: true, status: "dismissed" });
    }

    // confirm: block via Graph with page token
    const cfgRes = await fetch(`${SB_URL}/rest/v1/fb_pages?page_id=eq.${encodeURIComponent(pageId)}&select=page_access_token`, { headers: svc });
    const cfg = await cfgRes.json();
    const token = (Array.isArray(cfg) && cfg[0]?.page_access_token) || process.env.PAGE_ACCESS_TOKEN || "";
    const res = await fetch(`${GRAPH}/${pageId}/blocked`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user: userId, access_token: token }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok || data?.error) {
      const err = JSON.stringify(data).slice(0, 300);
      await fetch(offenderUrl, { method: "PATCH", headers: svc, body: JSON.stringify({ block_error: err, updated_at: new Date().toISOString() }) });
      return json({ error: `Block failed: ${err}` }, 502);
    }
    await fetch(offenderUrl, {
      method: "PATCH",
      headers: svc,
      body: JSON.stringify({ ban_status: "blocked", blocked_at: new Date().toISOString(), block_error: null, updated_at: new Date().toISOString() }),
    });
    return json({ ok: true, status: "blocked" });
  } catch (e: any) {
    console.error("[banned-ban]", e);
    return json({ error: "Ban action failed. Please try again." }, 500);
  }
}
