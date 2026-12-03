// Production entry: the built agent (`npm run build` → .aai/), behind sign-in. Every
// provider key is read from this process's environment and never reaches the browser —
// the page only ever talks to this server.
//
//   SESSION_SECRET=… SUPABASE_URL=… SUPABASE_ANON_KEY=… PUBLIC_URL=https://… node server.mjs
//
// The one rule that makes this server multi-tenant is the SDK's access gate: every request
// and WebSocket the agent sees carries `?client=` set to the signed-in user's tenant id,
// overwriting whatever the browser sent. The agent keys everything by that id (memory
// files, profile, apps, reminders, history), so a browser cannot name — and so cannot
// read — anyone else's. Behind a gate the SDK's workflow API (which takes a run's
// `clientId` from the caller's body) is closed: runs are started only by the agent's own
// tools, as the signed-in user.

import { executeStart } from "@alexkroman1/aai-cli/start";
import { cookieSignIn } from "@alexkroman1/aai-runtime/auth";
import { PostgrestClient } from "@supabase/postgrest-js";
import { createOAuth, loginPage } from "./auth.mjs";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * The `ServerGate` this app runs behind: AssemblyAI sign-in (Supabase OAuth, or a
 * loopback-only dev sign-in), a session cookie naming the tenant, and the app's own
 * `/app-logo/` route.
 */
export function createGate({ env = process.env, oauth } = {}) {
  const host = env.HOST?.trim() || "127.0.0.1";
  // The no-OAuth local sign-in exists only for a server nobody else can reach.
  const devLogin = env.ALLOW_DEV_LOGIN === "1" && LOOPBACK.has(host);
  if (env.ALLOW_DEV_LOGIN === "1" && !devLogin) {
    throw new Error("ALLOW_DEV_LOGIN=1 needs HOST=127.0.0.1: it signs anyone in");
  }
  if (!env.SESSION_SECRET || env.SESSION_SECRET.length < 32) {
    throw new Error("SESSION_SECRET must be set, at least 32 characters (openssl rand -hex 32)");
  }
  const provider =
    oauth ??
    (env.SUPABASE_URL && env.SUPABASE_ANON_KEY
      ? createOAuth({ supabaseUrl: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY })
      : undefined);
  if (!(provider || devLogin)) {
    throw new Error("Sign-in needs SUPABASE_URL and SUPABASE_ANON_KEY (see README: Sign in)");
  }
  const saveEmail = saveSignInEmail(env);
  const auth = cookieSignIn({
    secret: env.SESSION_SECRET,
    provider,
    cookieName: "aa_session",
    publicUrl: env.PUBLIC_URL?.trim() || undefined,
    devLogin: devLogin ? { user: "u_dev" } : false,
    loginPage,
    // Best-effort: a failure here (say, the database is down) never blocks sign-in.
    onSignIn: async (tenant, profile) => {
      await saveEmail?.(tenant, profile?.email).catch((err) =>
        console.warn("sign-in hook failed", err),
      );
    },
    onError: (err) => console.error("sign-in error", err),
  });
  return {
    identify: (req) => {
      const tenant = auth.user(req);
      return tenant ? { client: tenant } : undefined;
    },
    // A webhook that verifies its own signature.
    public: ["/api/composio/webhook"],
    async handle(req, res, url) {
      if (url.pathname.startsWith("/app-logo/")) {
        if (!auth.user(req)) return false; // on to the gate: a 401
        await appLogo(url, res);
        return true;
      }
      return auth.handle(req, res, url);
    },
    anonymous: { redirect: auth.loginPath },
  };
}

/** Composio's app logos, which the page may not load itself (its CSP is img-src 'self'). */
const LOGO_ORIGIN = "https://logos.composio.dev/api/";
const LOGO_MAX_BYTES = 256 * 1024;
const LOGO_TTL_MS = 24 * 60 * 60 * 1000;
const LOGO_CACHE_MAX = 500;
/** Insertion order is recency order: a hit is re-inserted, the oldest evicted. */
const logos = new Map();

/** The response body, or null past `max` bytes: read as a stream, never buffered whole. */
async function readCapped(body, max) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Composio's logo for `slug`, or undefined. Only successes are cached. */
async function fetchLogo(slug) {
  const up = await fetch(`${LOGO_ORIGIN}${slug}`, { signal: AbortSignal.timeout(5000) }).catch(
    () => undefined,
  );
  const type = up?.headers.get("content-type") ?? "";
  if (!(up?.ok && up.body && type.startsWith("image/"))) return;
  if (Number(up.headers.get("content-length") ?? 0) > LOGO_MAX_BYTES) return;
  const body = await readCapped(up.body, LOGO_MAX_BYTES).catch(() => null);
  return body ? { at: Date.now(), type, body } : undefined;
}

/**
 * `GET /app-logo/<slug>`: the app's logo, fetched from Composio by this server and cached,
 * so the page's CSP stays strict and the browser never calls a third party. Only an app
 * slug is accepted, and only an image is passed on.
 */
async function appLogo(url, res) {
  const slug = url.pathname.slice("/app-logo/".length);
  if (!/^[a-z0-9_-]{1,64}$/.test(slug)) {
    res.writeHead(400).end();
    return;
  }
  let hit = logos.get(slug);
  if (hit && hit.at + LOGO_TTL_MS < Date.now()) hit = undefined;
  hit ??= await fetchLogo(slug);
  logos.delete(slug);
  if (!hit) {
    res.writeHead(404).end();
    return;
  }
  logos.set(slug, hit);
  if (logos.size > LOGO_CACHE_MAX) logos.delete(logos.keys().next().value);
  res.writeHead(200, {
    "content-type": hit.type,
    "cache-control": "private, max-age=86400",
    "x-content-type-options": "nosniff",
    // An SVG opened directly would be a document on OUR origin: let it run nothing.
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  });
  res.end(hit.body);
}

/**
 * On sign-in, keep the AssemblyAI account's email as the user's profile email unless one
 * is saved: it is where "email me" sends (email.ts), and no page asks for it. Needs the
 * agent's Supabase secret key; without it, nothing is saved.
 */
function saveSignInEmail(env) {
  const url = env.SUPABASE_URL?.replace(/\/+$/, "");
  const key = env.SUPABASE_SECRET_KEY;
  if (!(url && key)) return;
  const db = new PostgrestClient(`${url}/rest/v1`, {
    headers: { apikey: key, authorization: `Bearer ${key}` },
  });
  return async (tenant, email) => {
    if (!email) return;
    const { error, status } = await db
      .from("profile")
      .upsert(
        { client_id: tenant, key: "email", value: email.toLowerCase() },
        { onConflict: "client_id,key", ignoreDuplicates: true },
      );
    if (error) throw new Error(`profile email not saved: ${status} ${error.message}`);
  };
}

if (import.meta.main) {
  await executeStart({ cwd: import.meta.dirname, gate: createGate() });
}
