// Sign-in: what is ours about it. The routes, cookies and PKCE round trip are the SDK's
// (`cookieSignIn`, wired in server.mjs); this file is the provider it calls, the tenant
// id it signs in as, and the login page it shows.
//
// Everyone signs in with their AssemblyAI account: Supabase Auth runs the OAuth flow
// against AssemblyAI's OIDC issuer (a custom provider, `custom:assemblyai`, registered
// by scripts/setup-auth.mjs). The server exchanges the code itself and issues its OWN
// session cookie naming the tenant; nothing about the Supabase session reaches the
// browser.

import { createClient } from "@supabase/supabase-js";

export const PROVIDER = "custom:assemblyai";

/**
 * What sign-in asks AssemblyAI for. `aai:api` is what the API-key exchange checks for
 * (each user's sessions run on their own key, assemblyai-keys.mjs); `offline_access`
 * gets a refresh token, so the key can be renewed before it rotates. The same list is
 * registered on the Supabase provider (scripts/setup-auth.mjs).
 */
export const SCOPES = "openid email profile offline_access aai:api";

/** The agent's id for a Supabase user: "u_" and the uuid's hex. */
export function tenantId(userId) {
  const hex = String(userId).replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error(`not a Supabase user id: ${userId}`);
  return `u_${hex}`;
}

/**
 * Supabase as a `cookieSignIn` provider. Supabase runs its own PKCE (and its own state
 * with the upstream IdP), so the SDK's challenge goes unused: supabase-js's verifier
 * rides in the SDK's signed flow cookie as `carry`, and the callback carries no `state`.
 */
export function createOAuth({ supabaseUrl, anonKey }) {
  // A fresh client per request, with storage that only lives for that request.
  const client = (store) =>
    createClient(supabaseUrl, anonKey, {
      auth: {
        flowType: "pkce",
        persistSession: true,
        autoRefreshToken: false,
        detectSessionInUrl: false,
        storage: {
          getItem: (k) => store.get(k) ?? null,
          setItem: (k, v) => void store.set(k, v),
          removeItem: (k) => void store.delete(k),
        },
      },
    });
  return {
    echoesState: false,
    async start(redirectTo) {
      const store = new Map();
      const { data, error } = await client(store).auth.signInWithOAuth({
        provider: PROVIDER,
        options: { redirectTo, skipBrowserRedirect: true, scopes: SCOPES },
      });
      if (error || !data?.url) throw new Error(error?.message ?? "no sign-in URL");
      return { url: data.url, carry: JSON.stringify([...store]) };
    },
    async finish(code, { carry }) {
      const store = new Map(JSON.parse(carry ?? "[]"));
      const { data, error } = await client(store).auth.exchangeCodeForSession(code);
      if (error || !data?.user) throw new Error(error?.message ?? "sign-in failed");
      // AssemblyAI's own tokens, which Supabase passes through: what `onSignIn` trades
      // for the user's API key (assemblyai-keys.mjs). `profile` reaches `onSignIn`
      // only, never the cookie or the browser.
      return {
        user: tenantId(data.user.id),
        profile: {
          email: data.user.email ?? "",
          accessToken: data.session?.provider_token ?? undefined,
          refreshToken: data.session?.provider_refresh_token ?? undefined,
        },
      };
    },
  };
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** `cookieSignIn`'s `loginPage`: `error` is one of the SDK's fixed messages. */
export function loginPage(error, { startUrl, devLoginUrl }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in</title>
<style>
  html,body{height:100%;margin:0;background:#070a14;color:#e7e7ea;font:16px system-ui,sans-serif}
  body{display:grid;place-items:center}
  main{display:flex;flex-direction:column;align-items:center;gap:16px;width:min(84vw,20rem);text-align:center}
  .orb{width:96px;height:96px;border-radius:50%;background:radial-gradient(circle at 35% 30%,#8b9dff 0%,#4f6bff 45%,#1f2b66 100%);box-shadow:0 0 3rem .25rem #4f6bff55}
  h1{font-size:20px;margin:8px 0 0}
  p{margin:0;opacity:.6;font-size:14px;line-height:1.5}
  a.btn,button{display:block;width:100%;box-sizing:border-box;font:inherit;font-weight:600;padding:12px 16px;border-radius:12px;border:0;background:#6d8bff;color:#0c0c0e;text-decoration:none;cursor:pointer}
  button.dev{background:#18181b;color:#e7e7ea;border:1px solid #2a2a30;font-weight:500}
  .err{color:#ff6b6b;opacity:1}
</style></head>
<body><main>
  <div class="orb" aria-hidden="true"></div>
  <h1>Your voice assistant</h1>
  <p>Sign in to talk. Your memory, apps and conversations are yours alone.</p>
  ${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ""}
  <a class="btn" href="${escapeHtml(startUrl)}">Sign in with AssemblyAI</a>
  ${devLoginUrl ? `<form method="post" action="${escapeHtml(devLoginUrl)}" style="width:100%"><button class="dev" type="submit">Local dev sign-in</button></form>` : ""}
</main></body></html>`;
}
