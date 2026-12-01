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
  const auth = createAuth({ sessions, oauth: signIn, publicUrl: env.PUBLIC_URL, devLogin });
  const inner = agent ?? (await createProjectServer({ cwd })).node;

  const server = http.createServer((req, res) => {
    // Nothing a request carries may take the process down: a throw here would be an
    // unhandled rejection, which ends a Node process.
    handleRequest(req, res).catch((err) => {
      console.error("request error", err);
      // Mid-response, a body can't be fixed up: drop the connection instead.
      if (res.headersSent) return res.destroy();
      const bad = err instanceof TypeError; // new URL() on a malformed path
      res.writeHead(bad ? 400 : 500, { "content-type": "application/json" });
      res.end(bad ? '{"error":"bad request"}' : '{"error":"server error"}');
    });
  });

  async function handleRequest(req, res) {
    const url = new URL(req.url ?? "/", "http://x");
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

    const user = auth.user(req);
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
      req.url = withTenant(req.url, user.tenant);
      inner.emit("upgrade", req, socket, head);
    } catch (err) {
      console.error("upgrade error", err);
      socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
    }
  });

  return { server, host };
}

if (import.meta.main) {
  const { server, host } = await createServer();
  const port = Number(process.env.PORT ?? 3000);
  server.listen(port, host, () => console.log(`assembly-agent on http://${host}:${port}`));
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
