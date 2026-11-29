import { createBrowserClient } from "@supabase/ssr";

// Use this project's current Supabase publishable key. The old legacy anon
// JWT is rejected by the project's REST API (UNAUTHORIZED_INVALID_API_KEY).
const SUPABASE_URL = "https://wbdyjpjbczfunyhhmtry.supabase.co";
const SUPABASE_PUBLISHABLE_KEY =
  "sb_publishable_aQq0-MD_7-rw8sLgAtbJFw_x49dHVmZ";

export function createClient() {
  // This app is client-only (no server middleware syncing the PKCE code
  // verifier into cookies), so the default PKCE flow breaks whenever the
  // recovery/magic-link email is opened in a different tab, browser, or
  // device than the one that requested it ("PKCE code verifier not found
  // in storage"). Implicit flow puts the session tokens directly in the
  // redirect URL's hash instead, so no stored verifier is needed.
  return createBrowserClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: { flowType: "implicit" },
  });
}

export const WORKER_BASE_URL = process.env.NEXT_PUBLIC_WORKER_BASE_URL || "";
