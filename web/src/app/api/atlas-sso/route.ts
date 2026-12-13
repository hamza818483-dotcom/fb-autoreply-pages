export const runtime = "edge";

// ATLAS website -> FB Auto-Reply SSO bridge (user, 2026-12-12).
// Opening Automation from atlascourses.com admin must not ask for a second
// login; direct access to this app keeps its own login. The website passes
// its Supabase access token in the URL hash (never sent to a server/log);
// the dashboard strips it immediately and POSTs it here same-origin.
// We verify the token's ES256 signature against the ATLAS project's JWKS,
// require an allowlisted ATLAS admin email, then mint a one-time magic-link
// token_hash for the automation super_admin via the service-role Admin API.
// The client exchanges token_hash for its normal session (verifyOtp).

const ATLAS_ISSUER = "https://vkucxxghqtlzvnlrlkmh.supabase.co/auth/v1";
const ATLAS_JWKS = `${ATLAS_ISSUER}/.well-known/jwks.json`;
const AUTOMATION_SUPABASE_URL = "https://wbdyjpjbczfunyhhmtry.supabase.co";
const AUTOMATION_ADMIN_EMAIL = "hamza818483@gmail.com";
// ATLAS admin accounts (public.user_roles role='admin', checked 2026-12-14).
const ATLAS_ADMIN_EMAILS = new Set([
  "hamza818483@gmail.com",
  "hamza818483new@gmail.com",
  "admin@atlascourses.com",
]);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function b64urlToJson(s: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));
}

async function verifyAtlasToken(token: string): Promise<string | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = b64urlToJson(parts[0]);
    payload = b64urlToJson(parts[1]);
  } catch {
    return null;
  }
  if (header.alg !== "ES256" || typeof header.kid !== "string") return null;
  if (payload.iss !== ATLAS_ISSUER) return null;
  if (payload.aud !== "authenticated" || payload.role !== "authenticated") return null;
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= Date.now()) return null;
  const email = typeof payload.email === "string" ? payload.email.toLowerCase() : "";
  if (!ATLAS_ADMIN_EMAILS.has(email)) return null;

  const jwksRes = await fetch(ATLAS_JWKS, { signal: AbortSignal.timeout(10000) });
  if (!jwksRes.ok) return null;
  const jwks = (await jwksRes.json()) as { keys?: Array<Record<string, string>> };
  const jwk = (jwks.keys || []).find((k) => k.kid === header.kid && k.kty === "EC");
  if (!jwk) return null;
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    b64urlToBytes(parts[2]) as BufferSource,
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`) as BufferSource
  );
  return ok ? email : null;
}

export async function POST(request: Request) {
  let accessToken = "";
  try {
    const body = (await request.json()) as { access_token?: string };
    accessToken = body.access_token || "";
  } catch {
    return json({ error: "bad_request" }, 400);
  }
  if (!accessToken) return json({ error: "missing_token" }, 400);

  const email = await verifyAtlasToken(accessToken).catch(() => null);
  if (!email) return json({ error: "unauthorized" }, 401);

  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!serviceKey) return json({ error: "sso_not_configured" }, 500);

  const linkRes = await fetch(`${AUTOMATION_SUPABASE_URL}/auth/v1/admin/generate_link`, {
    method: "POST",
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      type: "magiclink",
      email: AUTOMATION_ADMIN_EMAIL,
      options: { redirect_to: "https://fb-autoreply-pages.pages.dev/" },
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!linkRes.ok) return json({ error: "link_failed" }, 502);
  const link = (await linkRes.json()) as {
    hashed_token?: string;
    properties?: { hashed_token?: string };
  };
  const tokenHash = link.properties?.hashed_token || link.hashed_token || "";
  if (!tokenHash) return json({ error: "link_failed" }, 502);
  return json({ token_hash: tokenHash });
}
