// Sign-in, and the one rule that makes this server multi-tenant.
//
// Everyone signs in with their AssemblyAI account: Supabase Auth runs the OAuth flow
// against AssemblyAI's OIDC issuer (a custom provider, `custom:assemblyai`, registered
// by scripts/setup-auth.mjs). The server holds the PKCE verifier for the round trip,
// exchanges the code itself, and then issues its OWN session cookie — signed, HttpOnly —
// naming the Supabase user. Nothing about the Supabase session reaches the browser.
//
// The rule: every request and WebSocket the agent sees carries `?client=` set HERE, to
// the signed-in user's tenant id, overwriting whatever the browser sent. The agent keys
// everything by that id (memory files, profile, apps, reminders, history), so a browser
// cannot name — and so cannot read — anyone else's.

import { createHmac, timingSafeEqual } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

export const SESSION_COOKIE = "aa_session";
const PKCE_COOKIE = "aa_pkce";
export const PROVIDER = "custom:assemblyai";
const SESSION_DAYS = 30;
const PKCE_TTL_S = 600;
/** What `?client=` must look like on the agent's side (the SDK's CLIENT_ID_RE). */
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** The agent's id for a Supabase user: "u_" and the uuid's hex. */
export function tenantId(userId) {
  const hex = String(userId).replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error(`not a Supabase user id: ${userId}`);
  return `u_${hex}`;
}

export function readCookie(header, name) {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0 || part.slice(0, i).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // A malformed escape (`%E0%A4%A`) is a cookie we didn't set: skip it, never throw,
      // and keep looking — a later cookie of the same name may be the real one.
    }
  }
}

function cookie(name, value, { maxAge, secure }) {
  return [
    `${name}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/**
 * The session cookie's sign and check. `tenant.expiresAtSeconds.hmac`: the HMAC covers
 * both, under SESSION_SECRET, so a cookie can't be edited to name another tenant or to
 * live longer, and rotating the secret signs everyone out.
 */
export function createSessions(secret, now = () => Date.now()) {
  if (!secret || secret.length < 32) {
    throw new Error("SESSION_SECRET must be set, at least 32 characters (openssl rand -hex 32)");
  }
  const mac = (body) => createHmac("sha256", secret).update(body).digest("base64url");
  return {
    issue(tenant) {
      if (!CLIENT_ID_RE.test(tenant)) throw new Error("bad tenant id");
      const exp = Math.floor(now() / 1000) + SESSION_DAYS * 86_400;
      const body = `${tenant}.${exp}`;
      return `${body}.${mac(body)}`;
    },
    /** `{ tenant }` for a good, unexpired cookie; else undefined. */
    verify(value) {
      const parts = String(value ?? "").split(".");
      if (parts.length !== 3) return;
      const [tenant, exp, sig] = parts;
      const want = Buffer.from(mac(`${tenant}.${exp}`));
      const got = Buffer.from(sig);
      if (want.length !== got.length || !timingSafeEqual(want, got)) return;
      if (!CLIENT_ID_RE.test(tenant) || Number(exp) * 1000 <= now()) return;
      return { tenant };
    },
    maxAge: SESSION_DAYS * 86_400,
  };
}

/** Supabase's OAuth half: start the flow, and finish it into a user. */
export function createOAuth({ supabaseUrl, anonKey }) {
  // A fresh client per request, with storage that only lives for that request: the
  // PKCE verifier is carried between /auth/start and /auth/callback in a cookie instead.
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
    /** The provider's consent URL, and the verifier state to keep until the callback. */
    async start(redirectTo) {
      const store = new Map();
      const { data, error } = await client(store).auth.signInWithOAuth({
        provider: PROVIDER,
        options: { redirectTo, skipBrowserRedirect: true, scopes: "openid email profile" },
      });
      if (error || !data?.url) throw new Error(error?.message ?? "no sign-in URL");
      return { url: data.url, state: JSON.stringify([...store]) };
    },
    /** The signed-in Supabase user for a callback's `code`. */
    async finish(code, state) {
      const store = new Map(JSON.parse(state));
      const { data, error } = await client(store).auth.exchangeCodeForSession(code);
      if (error || !data?.user) throw new Error(error?.message ?? "sign-in failed");
      return { id: data.user.id, email: data.user.email ?? "" };
    },
  };
}

/**
 * The HTTP side: `/login`, `/auth/start`, `/auth/callback`, `/logout`, and the check
 * every other request goes through. `devLogin` (loopback only, see server.mjs) signs in a
 * fixed local user without OAuth, for running the app before a Connected App exists.
 */
export function createAuth({ sessions, oauth, publicUrl, devLogin = false, onSignIn }) {
  const secure = (req) =>
    req.socket.encrypted ||
    String(req.headers["x-forwarded-proto"] ?? "").startsWith("https") ||
    String(publicUrl ?? "").startsWith("https:");
  const origin = (req) =>
    publicUrl?.replace(/\/+$/, "") ||
    `${secure(req) ? "https" : "http"}://${req.headers.host ?? "localhost"}`;
  const redirect = (res, location, cookies = []) => {
    res.writeHead(302, { location, "set-cookie": cookies, "cache-control": "no-store" });
    res.end();
  };

  return {
    /** The signed-in user of a request, or undefined. */
    user(req) {
      return sessions.verify(readCookie(req.headers.cookie, SESSION_COOKIE));
    },

    /** Answers the auth routes; false for any other path. */
    async handle(req, res, url) {
      switch (url.pathname) {
        case "/login":
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          });
          res.end(loginPage({ error: url.searchParams.get("error"), devLogin }));
          return true;
        case "/auth/start": {
          if (!oauth) {
            redirect(res, "/login?error=Sign-in+is+not+configured");
            return true;
          }
          const { url: to, state } = await oauth.start(`${origin(req)}/auth/callback`);
          redirect(res, to, [
            cookie(PKCE_COOKIE, state, { maxAge: PKCE_TTL_S, secure: secure(req) }),
          ]);
          return true;
        }
        case "/auth/callback": {
          const clear = cookie(PKCE_COOKIE, "", { maxAge: 0, secure: secure(req) });
          const code = url.searchParams.get("code");
          const state = readCookie(req.headers.cookie, PKCE_COOKIE);
          const failed = url.searchParams.get("error_description") ?? url.searchParams.get("error");
          if (failed || !code || !state || !oauth) {
            redirect(
              res,
              `/login?error=${encodeURIComponent(failed || "Sign-in expired, try again")}`,
              [clear],
            );
            return true;
          }
          try {
            const user = await oauth.finish(code, state);
            const tenant = tenantId(user.id);
            // Best-effort: a failure here (say, the database is down) never blocks sign-in.
            await onSignIn?.({ tenant, email: user.email }).catch((err) =>
              console.warn("sign-in hook failed", err),
            );
            const value = sessions.issue(tenant);
            redirect(res, "/", [
              clear,
              cookie(SESSION_COOKIE, value, { maxAge: sessions.maxAge, secure: secure(req) }),
            ]);
          } catch (err) {
            redirect(res, `/login?error=${encodeURIComponent(String(err?.message ?? err))}`, [
              clear,
            ]);
          }
          return true;
        }
        case "/auth/dev": {
          if (!devLogin || req.method !== "POST") return false;
          const value = sessions.issue("u_dev");
          res.writeHead(303, {
            location: "/",
            "set-cookie": cookie(SESSION_COOKIE, value, { maxAge: sessions.maxAge, secure: false }),
          });
          res.end();
          return true;
        }
        case "/logout": {
          // The page's stored session id and client state belong to the user leaving:
          // a page that clears them, so the next person on this browser starts clean.
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "set-cookie": cookie(SESSION_COOKIE, "", { maxAge: 0, secure: secure(req) }),
            "cache-control": "no-store",
          });
          res.end(
            "<!doctype html><script>try{sessionStorage.clear();localStorage.clear()}catch{}" +
              'location.replace("/login")</script>',
          );
          return true;
        }
        default:
          return false;
      }
    },
  };
}

/** `url` with `?client=` forced to `tenant`, whatever the browser put there. */
export function withTenant(rawUrl, tenant) {
  const url = new URL(rawUrl ?? "/", "http://x");
  url.searchParams.set("client", tenant);
  return `${url.pathname}${url.search}`;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function loginPage({ error, devLogin }) {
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
  <a class="btn" href="/auth/start">Sign in with AssemblyAI</a>
  ${devLogin ? '<form method="post" action="/auth/dev" style="width:100%"><button class="dev" type="submit">Local dev sign-in</button></form>' : ""}
</main></body></html>`;
}
