// Production entry: the built agent (`npm run build` → .aai/), behind sign-in (auth.mjs).
// Every provider key is read from this process's environment and never reaches the
// browser — the page only ever talks to this server.
//
//   SESSION_SECRET=… SUPABASE_URL=… SUPABASE_ANON_KEY=… PUBLIC_URL=https://… node server.mjs

import http from "node:http";
import { createProjectServer } from "@alexkroman1/aai-cli/start";
import { createAuth, createOAuth, createSessions, withTenant } from "./auth.mjs";

/** Reached without signing in: health checks, and a webhook that verifies its own signature. */
const PUBLIC_PATHS = new Set(["/health", "/api/composio/webhook"]);

/**
 * The SDK's workflow HTTP API (`/workflows/runs` and friends) takes a run's input —
 * including the `clientId` it acts for — from the caller, and returns any run by id. The
 * page never uses it; open, it would let one user start a job on another's apps and read
 * the answer. Runs are started only by the agent's own tools, as the signed-in user.
 */
function isWorkflowApi(pathname) {
  let p;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    return true; // undecodable: refuse rather than guess
  }
  p = p.toLowerCase().replace(/[\\/]+/g, "/");
  return p === "/workflows" || p.startsWith("/workflows/");
}

/**
 * A PATH that hides a separator from one parser but not another: never forwarded. Only
 * the path, before any `?`: an encoded slash in a query value (`?path=memory%2F…`) is
 * ordinary data.
 */
const rawPath = (rawUrl) => String(rawUrl ?? "").split("?", 1)[0];
const ENCODED_SEPARATOR = /%2f|%5c|\\/i;

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export async function createServer({
  cwd = import.meta.dirname,
  env = process.env,
  agent,
  oauth,
} = {}) {
  const host = env.HOST?.trim() || "0.0.0.0";
  // The no-OAuth local sign-in exists only for a server nobody else can reach.
  const devLogin = env.ALLOW_DEV_LOGIN === "1" && LOOPBACK.has(host);
  if (env.ALLOW_DEV_LOGIN === "1" && !devLogin) {
    throw new Error("ALLOW_DEV_LOGIN=1 needs HOST=127.0.0.1: it signs anyone in");
  }
  const sessions = createSessions(env.SESSION_SECRET);
  const signIn =
    oauth ??
    (env.SUPABASE_URL && env.SUPABASE_ANON_KEY
      ? createOAuth({ supabaseUrl: env.SUPABASE_URL, anonKey: env.SUPABASE_ANON_KEY })
      : undefined);
  if (!(signIn || devLogin)) {
    throw new Error("Sign-in needs SUPABASE_URL and SUPABASE_ANON_KEY (see README: Sign in)");
  }
  const auth = createAuth({
    sessions,
    oauth: signIn,
    publicUrl: env.PUBLIC_URL,
    devLogin,
    onSignIn: saveSignInEmail(env),
  });
  const project = agent ? undefined : await createProjectServer({ cwd });
  const inner = agent ?? project.node;

  const server = http.createServer((req, res) => {
    // Nothing a request carries may take the process down: a throw here would be an
    // unhandled rejection, which ends a Node process.
    let url;
    try {
      url = new URL(req.url ?? "/", "http://x");
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end('{"error":"bad request"}');
    }
    handleRequest(req, res, url).catch((err) => {
      console.error("request error", err);
      // Mid-response, a body can't be fixed up: drop the connection instead.
      if (res.headersSent) return res.destroy();
      res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"server error"}');
    });
  });

  async function handleRequest(req, res, url) {
    try {
      if (await auth.handle(req, res, url)) return;
    } catch (err) {
      console.error("auth error", err);
      res.writeHead(302, { location: `/login?error=${encodeURIComponent("Sign-in failed")}` });
      res.end();
      return;
    }

    if (PUBLIC_PATHS.has(url.pathname)) {
      // No user: strip any claimed one, so a public route can't be told whose it is.
      url.searchParams.delete("client");
      req.url = `${url.pathname}${url.search}`;
      inner.emit("request", req, res);
      return;
    }

    if (ENCODED_SEPARATOR.test(url.pathname) || ENCODED_SEPARATOR.test(rawPath(req.url))) {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end('{"error":"bad request"}');
    }
    // From here on the agent's server sees the URL as WE parsed it, so the check below and
    // its router can never read two different paths out of one request.
    req.url = `${url.pathname}${url.search}`;
    if (isWorkflowApi(url.pathname)) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end('{"error":"not found"}');
    }
    const user = auth.user(req);
    if (user && url.pathname.startsWith("/app-logo/")) return await appLogo(url, res);
    if (user && url.pathname.startsWith("/artifacts/")) {
      return await artifactFile(env, user.tenant, url, res);
    }
    if (user) {
      req.url = withTenant(req.url, user.tenant);
      inner.emit("request", req, res);
      return;
    }

    const wantsPage =
      req.method === "GET" && String(req.headers.accept ?? "").includes("text/html");
    if (wantsPage) {
      res.writeHead(302, { location: "/login", "cache-control": "no-store" });
      return res.end();
    }
    res.writeHead(401, { "content-type": "application/json" });
    res.end('{"error":"sign in"}');
  }

  // The voice session and the inbox are WebSockets: same check, same forced ?client=.
  server.on("upgrade", (req, socket, head) => {
    // An EventEmitter listener that throws is an uncaught exception: the whole process,
    // every user. Nothing below may escape.
    try {
      const user = auth.user(req);
      if (!user) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (ENCODED_SEPARATOR.test(rawPath(req.url)) || isWorkflowApi(path)) {
        socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      req.url = withTenant(req.url, user.tenant);
      inner.emit("upgrade", req, socket, head);
    } catch (err) {
      console.error("upgrade error", err);
      socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    }
  });

  /** Stop: the agent's sessions and sockets first (they never close on their own), then us. */
  const close = async () => {
    server.closeAllConnections();
    await Promise.race([
      Promise.all([project?.close(), new Promise((r) => server.close(r))]),
      new Promise((r) => setTimeout(r, 3000).unref()),
    ]);
  };

  return { server, host, close };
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

// --- Artifacts: what the assistant built for a user (agent artifacts.ts) ----------------
// Served here rather than by the agent, whose routes answer only JSON: one user's own
// file, read with the agent's Supabase key by the SIGNED-IN user's id, never one the
// request names. A file is model-written and may carry script, so it is sandboxed by its
// CSP: an opaque origin (no cookies, no /api as this user), nothing loaded from anywhere,
// nothing sent anywhere. Only a page or document is HTML; every other file is text.

const ARTIFACT_PATH = /^\/artifacts\/([a-z0-9][a-z0-9-]{0,47})(?:\.[a-z0-9]{1,8})?$/;
export const ARTIFACT_CSP =
  "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads; " +
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; " +
  "base-uri 'none'; frame-ancestors 'self'";
/** What a downloaded file is; shown in the browser, every non-HTML file is plain text. */
const DOWNLOAD_TYPES = {
  html: "text/html",
  csv: "text/csv",
  md: "text/markdown",
  ics: "text/calendar",
  json: "application/json",
};

async function artifactFile(env, tenant, url, res) {
  const slug = url.pathname.match(ARTIFACT_PATH)?.[1];
  const base = env.SUPABASE_URL?.replace(/\/+$/, "");
  const key = env.SUPABASE_SECRET_KEY;
  const notFound = () => {
    res.writeHead(404, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end("No such artifact.");
  };
  if (!(slug && base && key)) return notFound();
  const found = await fetch(
    `${base}/rest/v1/artifacts?client_id=eq.${encodeURIComponent(tenant)}` +
      `&slug=eq.${slug}&select=extension,content&limit=1`,
    { headers: { apikey: key, authorization: `Bearer ${key}` } },
  );
  if (!found.ok) throw new Error(`artifact not read: ${found.status}`);
  const [row] = await found.json();
  if (!row?.content) return notFound();
  const download = url.searchParams.has("download");
  const type = download
    ? (DOWNLOAD_TYPES[row.extension] ?? "text/plain")
    : row.extension === "html"
      ? "text/html"
      : "text/plain";
  res.writeHead(200, {
    "content-type": `${type}; charset=utf-8`,
    "content-security-policy": ARTIFACT_CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    ...(download
      ? { "content-disposition": `attachment; filename="${slug}.${row.extension}"` }
      : {}),
  });
  res.end(row.content);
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
  return async ({ tenant, email }) => {
    if (!email) return;
    const res = await fetch(`${url}/rest/v1/profile?on_conflict=client_id,key`, {
      method: "POST",
      headers: {
        apikey: key,
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        prefer: "resolution=ignore-duplicates,return=minimal",
      },
      body: JSON.stringify({ client_id: tenant, key: "email", value: email.toLowerCase() }),
    });
    if (!res.ok) throw new Error(`profile email not saved: ${res.status}`);
  };
}

if (import.meta.main) {
  const { server, host, close } = await createServer();
  const port = Number(process.env.PORT ?? 3000);
  server.listen(port, host, () => console.log(`assembly-agent on http://${host}:${port}`));
  // The first Ctrl-C (or SIGTERM) shuts down cleanly, waiting at most 3 s; a second one
  // exits at once.
  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log("shutting down…");
    void close().finally(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
