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
//
// And every user runs on their OWN AssemblyAI key (assemblyai-keys.mjs): sign-in trades
// their AssemblyAI tokens for it, sign-out revokes it, and `credentials` hands it to
// each of their sessions and to the runs those start, in place of the operator's. A
// user with no key is refused, told to sign in again; their runs spend no key at all.

import { dirname } from "node:path";
import { executeStart } from "@alexkroman1/aai-cli/start";
import { cookieSignIn } from "@alexkroman1/aai-runtime/auth";
import {
  createAssemblyAIOAuth,
  createConnectionTable,
  createKeyStore,
} from "./assemblyai-keys.mjs";
import { createOAuth, loginPage } from "./auth.mjs";
import { serviceDb } from "./service-db.mjs";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
/** The local dev sign-in's tenant: it runs on `.env`'s key. */
const DEV_USER = "u_dev";

/** Why a signed-in user with no key of their own cannot talk to the assistant. */
export const NOT_CONNECTED =
  "Your AssemblyAI account isn't connected to this assistant. Sign out and sign in again to connect it.";
/** Why one whose key could not be read right now cannot either. */
export const KEY_UNAVAILABLE =
  "Your AssemblyAI key couldn't be read just now. Try again in a minute.";

/**
 * The `ServerGate` this app runs behind: AssemblyAI sign-in (Supabase OAuth, or a
 * loopback-only dev sign-in), a session cookie naming the tenant, and the app's own
 * `/app-logo/` route.
 */
export function createGate({ env = process.env, oauth, keys } = {}) {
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
    devLogin: devLogin ? { user: DEV_USER } : false,
    loginPage,
    // Best-effort: a failure here (say, the database is down) never blocks sign-in. A
    // user whose key could not be made is told so by their session (`credentials`).
    onSignIn: async (tenant, profile) => {
      await Promise.all([
        saveEmail?.(tenant, profile?.email).catch((err) =>
          console.warn("sign-in hook failed", err),
        ),
        profile?.accessToken
          ? keys
              ?.connect(tenant, profile)
              .catch((err) => console.warn("AssemblyAI key not connected", err))
          : undefined,
      ]);
    },
    // Revokes the user's key, so a signed-out browser leaves nothing spendable behind.
    onSignOut: async (tenant) => {
      await keys
        ?.disconnect(tenant)
        .catch((err) => console.warn("AssemblyAI key not revoked", err));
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
      if (await sendToConnect(req, res, url, auth.user(req), keys)) return true;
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

/** The page's address once sign-in has been asked to connect a key: it is not asked twice. */
const CONNECT_RETURN = "/?connect=1";

/**
 * A signed-in user with no key of their own (say, signed in before per-user keys)
 * opening the page is sent through sign-in, which makes their key, rather than shown an
 * orb whose every session is refused. Once only: back from it (`?connect=1`) still
 * without a key, or with the key store unreadable, the page loads and the session says
 * why. Without that, an exchange that keeps failing would bounce between the page and an
 * IdP that consents at once, forever.
 */
async function sendToConnect(req, res, url, tenant, keys) {
  if (!(keys && tenant) || tenant === DEV_USER) return false;
  if (req.method !== "GET" || url.pathname !== "/" || url.searchParams.has("connect")) {
    return false;
  }
  try {
    if (await keys.keyFor(tenant)) return false;
  } catch {
    return false; // unreadable: the session says so (KEY_UNAVAILABLE)
  }
  res.writeHead(302, {
    location: `/auth/start?next=${encodeURIComponent(CONNECT_RETURN)}`,
    "cache-control": "no-store",
  });
  res.end();
  return true;
}

/**
 * Each user's own AssemblyAI key store (assemblyai-keys.mjs), or undefined where this
 * deployment issues none (no ASSEMBLYAI_OAUTH_CLIENT_ID: everyone runs on `.env`'s key).
 * It needs the AssemblyAI Connected App's client (the same one sign-in uses) and the
 * agent's Supabase secret key, which the keys are kept under; a client id without the
 * rest is a startup error, not a deployment that turns every user away.
 */
export function createKeys(env = process.env) {
  const clientId = env.ASSEMBLYAI_OAUTH_CLIENT_ID;
  if (!clientId) return;
  const clientSecret = env.ASSEMBLYAI_OAUTH_CLIENT_SECRET;
  const supabaseUrl = env.SUPABASE_URL;
  const secretKey = env.SUPABASE_SECRET_KEY;
  const missing = Object.entries({
    ASSEMBLYAI_OAUTH_CLIENT_SECRET: clientSecret,
    SUPABASE_URL: supabaseUrl,
    SUPABASE_SECRET_KEY: secretKey,
  })
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length > 0) {
    throw new Error(
      `ASSEMBLYAI_OAUTH_CLIENT_ID is set, so per-user keys need ${missing.join(", ")}`,
    );
  }
  return createKeyStore({
    oauth: createAssemblyAIOAuth({ clientId, clientSecret }),
    table: createConnectionTable({ supabaseUrl, secretKey }),
  });
}

const NOT_CONNECTED_ANSWER = Object.freeze({ refuse: NOT_CONNECTED });
const KEY_UNAVAILABLE_ANSWER = Object.freeze({ refuse: KEY_UNAVAILABLE });

/**
 * The SDK's per-client `credentials` lookup, for their sessions and the runs those start:
 * the user's own key IN PLACE of the operator's (`{ keys }`), or — with none, or none
 * readable — a refusal with the reason (`{ refuse }`: the session tells them, and a run
 * spends no key). The dev sign-in runs on `.env`'s key (undefined: the server's own).
 *
 * The same key answers the same object, so the SDK's models built on it are reused
 * from session to session and walk to walk rather than rebuilt per call.
 */
export function sessionCredentials(keys, log = console) {
  /** tenant → { key, answer } for the key last answered. */
  const answers = new Map();
  return async (client) => {
    if (client === DEV_USER) return;
    let key;
    try {
      key = await keys.keyFor(client);
    } catch (err) {
      log.warn("AssemblyAI key lookup failed", err);
      return KEY_UNAVAILABLE_ANSWER;
    }
    if (!key) {
      answers.delete(client);
      return NOT_CONNECTED_ANSWER;
    }
    const known = answers.get(client);
    if (known?.key === key) return known.answer;
    const answer = Object.freeze({ keys: Object.freeze({ ASSEMBLYAI_API_KEY: key }) });
    answers.set(client, { key, answer });
    return answer;
  };
}

/**
 * On sign-in, keep the AssemblyAI account's email as the user's profile email unless one
 * is saved: it is where "email me" sends (email.ts), and no page asks for it. Needs the
 * agent's Supabase secret key; without it, nothing is saved.
 */
function saveSignInEmail(env) {
  const supabaseUrl = env.SUPABASE_URL;
  const secretKey = env.SUPABASE_SECRET_KEY;
  if (!(supabaseUrl && secretKey)) return;
  const db = serviceDb({ supabaseUrl, secretKey });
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
  const keys = createKeys();
  await executeStart({
    // The project root, where `aai build` writes .aai/.
    cwd: dirname(import.meta.dirname),
    gate: createGate({ keys }),
    // Without a key store, everyone runs on `.env`'s key, as before per-user keys.
    ...(keys ? { credentials: sessionCredentials(keys) } : {}),
  });
}
