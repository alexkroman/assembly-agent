// The server's edges, past the happy path in server.nodetest.mjs: the real Supabase OAuth
// round trip (PKCE verifier held by the server, never the browser), sign-in failures that
// must land on /login without a session, requests that must never reach the agent, the
// app-logo proxy (cached, image-only, size-capped), a throwing agent that must not take the
// process down, and the entry point's start and shutdown.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import { after, afterEach, before, mock, test } from "node:test";
import { SESSION_COOKIE, tenantId } from "./auth.mjs";
import { createServer } from "./server.mjs";
import { ALICE, client, cookiesOf, inner, listen, SECRET } from "./test-server.mjs";

const sessionOf = (res) =>
  res.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${SESSION_COOKIE}=`) && !c.includes("Max-Age=0"));

// A stand-in for Supabase: GoTrue's PKCE token exchange, PostgREST's profile upsert, and
// its artifacts table (read by the server's /artifacts/). Code "bad" is refused; code
// "noemail" signs in a user without an email.
const supa = { tokens: [], profiles: [], profileStatus: 201, artifacts: [], artifactReads: [] };
const supabase = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    if (req.url.startsWith("/rest/v1/artifacts")) {
      const q = new URL(req.url, "http://x").searchParams;
      supa.artifactReads.push({ query: Object.fromEntries(q), key: req.headers.apikey });
      if (q.get("slug") === "eq.broken") return res.writeHead(503).end();
      const rows = supa.artifacts.filter(
        (a) => `eq.${a.client_id}` === q.get("client_id") && `eq.${a.slug}` === q.get("slug"),
      );
      res.setHeader("content-type", "application/json");
      return res.end(
        JSON.stringify(rows.map(({ extension, content }) => ({ extension, content }))),
      );
    }
    if (req.url.startsWith("/rest/v1/profile")) {
      supa.profiles.push(body);
      return res.writeHead(supa.profileStatus).end();
    }
    supa.tokens.push({ url: req.url, apikey: req.headers.apikey, body });
    res.setHeader("content-type", "application/json");
    if (body.auth_code === "bad") {
      res.writeHead(400);
      return res.end(JSON.stringify({ error: "invalid_grant", error_description: "code used" }));
    }
    const email = body.auth_code === "noemail" ? null : "Alice@Example.com";
    res.end(
      JSON.stringify({
        access_token: "at",
        refresh_token: "rt",
        token_type: "bearer",
        expires_in: 3600,
        user: { id: ALICE, email, aud: "authenticated" },
      }),
    );
  });
});

let base;
let supabaseUrl;
let server;
let alice;
let get;
let upgrade;

before(async () => {
  supabaseUrl = await listen(supabase);
  ({ server } = await createServer({
    env: {
      SESSION_SECRET: SECRET,
      HOST: "127.0.0.1",
      SUPABASE_URL: `${supabaseUrl}/`,
      SUPABASE_ANON_KEY: "anon",
      SUPABASE_SECRET_KEY: "sb_secret_test",
      PUBLIC_URL: "https://agent.example/",
    },
    agent: inner,
  }));
  base = await listen(server);
  ({ get, upgrade } = client(base));
  alice = sessionOf(await callback(ALICE)).split(";")[0];
});
after(() => {
  server.close();
  supabase.close();
});
afterEach(() => mock.restoreAll());

/** /auth/start, then the provider's redirect back to /auth/callback with `code`. */
async function callback(code) {
  const start = await get("/auth/start");
  return get(`/auth/callback?code=${code}`, { cookie: cookiesOf(start) });
}

test("sign-in runs Supabase's PKCE flow: the server keeps the verifier and sends it with the code", async () => {
  supa.tokens.length = 0;
  const start = await get("/auth/start");
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get("location"));
  assert.equal(`${to.origin}${to.pathname}`, `${supabaseUrl}/auth/v1/authorize`);
  assert.equal(to.searchParams.get("provider"), "custom:assemblyai");
  assert.equal(to.searchParams.get("redirect_to"), "https://agent.example/auth/callback");
  assert.equal(to.searchParams.get("scopes"), "openid email profile");
  const pkce = start.headers.getSetCookie()[0];
  assert.match(pkce, /^aa_pkce=.+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);

  const done = await get(`/auth/callback?code=${ALICE}`, { cookie: cookiesOf(start) });
  assert.equal(done.headers.get("location"), "/");
  assert.match(sessionOf(done), /Secure/);
  assert.equal(supa.tokens.length, 1);
  const { url, apikey, body } = supa.tokens[0];
  assert.equal(url, "/auth/v1/token?grant_type=pkce");
  assert.equal(apikey, "anon");
  assert.equal(body.auth_code, ALICE);
  const challenge = createHash("sha256").update(body.code_verifier).digest("base64url");
  assert.equal(to.searchParams.get("code_challenge"), challenge);
  // The verifier cookie is spent.
  assert.ok(done.headers.getSetCookie().some((c) => /^aa_pkce=; .*Max-Age=0/.test(c)));
  const me = await get("/api/x", { cookie: sessionOf(done).split(";")[0] });
  assert.equal(await me.text(), `agent:/api/x?client=${tenantId(ALICE)}`);
});

test("a code Supabase refuses lands on /login with its reason, and no session", async () => {
  const res = await callback("bad");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/login?error=code%20used");
  assert.equal(sessionOf(res), undefined);
});

test("a tampered PKCE cookie fails sign-in instead of crashing", async () => {
  const res = await get(`/auth/callback?code=${ALICE}`, { cookie: "aa_pkce=not-json" });
  assert.match(res.headers.get("location"), /^\/login\?error=/);
  assert.equal(sessionOf(res), undefined);
});

test("the account email is saved lowercased; a missing email or a failed save never blocks sign-in", async () => {
  const warn = mock.method(console, "warn", () => {});
  supa.profiles.length = 0;
  assert.ok(sessionOf(await callback(ALICE)));
  assert.deepEqual(supa.profiles, [
    { client_id: tenantId(ALICE), key: "email", value: "alice@example.com" },
  ]);
  assert.ok(sessionOf(await callback("noemail")));
  assert.equal(supa.profiles.length, 1, "nothing saved without an email");
  supa.profileStatus = 500;
  try {
    assert.ok(sessionOf(await callback(ALICE)));
  } finally {
    supa.profileStatus = 201;
  }
  assert.match(String(warn.mock.calls[0].arguments[1]), /profile email not saved: 500/);
});

test("without SUPABASE_URL and SUPABASE_ANON_KEY, and no dev login, the server won't start", async () => {
  await assert.rejects(
    createServer({ env: { SESSION_SECRET: SECRET, SUPABASE_URL: "http://x" }, agent: inner }),
    /Sign-in needs SUPABASE_URL and SUPABASE_ANON_KEY/,
  );
});

test("dev login alone: /auth/start says sign-in isn't configured, and a GET can't sign in", async () => {
  const { server: dev, close } = await createServer({
    env: { SESSION_SECRET: SECRET, HOST: "localhost", ALLOW_DEV_LOGIN: "1" },
    agent: inner,
  });
  const at = await listen(dev);
  const start = await fetch(`${at}/auth/start`, { redirect: "manual" });
  assert.equal(start.headers.get("location"), "/login?error=Sign-in+is+not+configured");
  const cb = await fetch(`${at}/auth/callback?code=${ALICE}`, {
    redirect: "manual",
    headers: { cookie: "aa_pkce=x" },
  });
  assert.equal(sessionOf(cb), undefined);
  assert.match(await (await fetch(`${at}/login`)).text(), /Local dev sign-in/);
  assert.equal((await fetch(`${at}/auth/dev`, { redirect: "manual" })).status, 401);
  await close();
  assert.equal(dev.listening, false);
});

test("a failing provider at /auth/start sends the user back to /login", async () => {
  const err = mock.method(console, "error", () => {});
  const oauth = {
    start: async () => {
      throw new Error("provider down");
    },
  };
  const { server: s } = await createServer({
    env: { SESSION_SECRET: SECRET, HOST: "127.0.0.1" },
    agent: inner,
    oauth,
  });
  const at = await listen(s);
  const res = await fetch(`${at}/auth/start`, {
    redirect: "manual",
    headers: { host: "h.example", "x-forwarded-proto": "https" },
  });
  assert.equal(res.headers.get("location"), "/login?error=Sign-in%20failed");
  assert.equal(err.mock.calls[0].arguments[0], "auth error");
  s.close();
});

test("an undecodable path is refused before it can reach the agent", async () => {
  const res = await get("/%E0%A4%A", { cookie: alice });
  assert.equal(res.status, 404);
  assert.doesNotMatch(await res.text(), /agent:/);
});

test("a signed-in WebSocket to the workflow API, or with a hidden separator, is refused", async () => {
  for (const path of ["/workflows/runs", "/WORKFLOWS", "/x%2f..%2fworkflows/runs", "/a%5cb"]) {
    assert.equal((await upgrade(path, { cookie: alice })).status, 404, path);
  }
  assert.equal((await upgrade("/websocket", { cookie: alice })).status, 101);
});

test("an agent that throws gets a 500, or a dropped connection mid-response; the server stays up", async () => {
  const err = mock.method(console, "error", () => {});
  const agent = new EventEmitter();
  agent.on("request", (req, res) => {
    if (req.url.startsWith("/mid")) res.writeHead(200, { "content-type": "text/plain" });
    throw new Error("agent bug");
  });
  const { server: s } = await createServer({
    env: { SESSION_SECRET: SECRET, HOST: "127.0.0.1", ALLOW_DEV_LOGIN: "1" },
    agent,
  });
  const at = await listen(s);
  const dev = await fetch(`${at}/auth/dev`, { method: "POST", redirect: "manual" });
  const cookie = cookiesOf(dev);
  const res = await fetch(`${at}/boom`, { headers: { cookie } });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "server error" });
  await assert.rejects(async () => (await fetch(`${at}/mid`, { headers: { cookie } })).text());
  assert.equal(err.mock.calls[0].arguments[0], "request error");
  assert.equal((await fetch(`${at}/login`)).status, 200);
  s.close();
});

// ---- /app-logo/<slug>: Composio's logos, fetched by the server ----

const LOGO = "https://logos.composio.dev/api/";
const realFetch = globalThis.fetch;
/** Stubs fetch for Composio's logo origin only; `reply(slug)` is the upstream answer. */
function stubLogos(reply) {
  const calls = [];
  mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).startsWith(LOGO)) return realFetch(url, init);
    const slug = String(url).slice(LOGO.length);
    calls.push(slug);
    return reply(slug);
  });
  return calls;
}
const png = (body = "PNG", headers = {}) =>
  new Response(body, { headers: { "content-type": "image/png", ...headers } });
const stream = (chunks, fail) =>
  new ReadableStream({
    pull(c) {
      if (chunks.length) return c.enqueue(new Uint8Array(chunks.shift()));
      return fail ? c.error(new Error("reset")) : c.close();
    },
  });

test("a logo is passed on as an image under a locked-down CSP, and cached", async () => {
  const calls = stubLogos(() => png("<svg/>", { "content-type": "image/svg+xml" }));
  for (let i = 0; i < 2; i++) {
    const res = await get("/app-logo/gmail", { cookie: alice });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/svg+xml");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.match(res.headers.get("content-security-policy"), /default-src 'none'.*sandbox/);
    assert.equal(await res.text(), "<svg/>");
  }
  assert.deepEqual(calls, ["gmail"]);
});

test("anything but a small image from Composio is a 404, and isn't cached", async () => {
  const big = 256 * 1024 + 1;
  const replies = {
    html: () => new Response("<html>", { headers: { "content-type": "text/html" } }),
    missing: () => new Response("no", { status: 404, headers: { "content-type": "image/png" } }),
    down: () => Promise.reject(new Error("ECONNREFUSED")),
    "declared-big": () => png("x", { "content-length": String(big) }),
    "streamed-big": () => png(stream([new Array(big).fill(0)])),
    reset: () => png(stream([[1, 2, 3]], true)),
  };
  const calls = stubLogos((slug) => replies[slug]());
  for (const slug of Object.keys(replies)) {
    assert.equal((await get(`/app-logo/${slug}`, { cookie: alice })).status, 404, slug);
  }
  assert.equal((await get("/app-logo/html", { cookie: alice })).status, 404);
  assert.equal(calls.filter((s) => s === "html").length, 2, "a failure is fetched again");
});

test("a cached logo is refetched after a day, and the cache keeps at most 500", async () => {
  let n = 0;
  const calls = stubLogos((slug) => png(slug === "slack" ? `v${++n}` : slug));
  const day = 24 * 60 * 60 * 1000;
  assert.equal(await (await get("/app-logo/slack", { cookie: alice })).text(), "v1");
  const now = Date.now(); // the cached copy is no newer than this
  const later = mock.method(Date, "now", () => now + day + 1);
  try {
    assert.equal(await (await get("/app-logo/slack", { cookie: alice })).text(), "v2");
  } finally {
    later.mock.restore();
  }
  for (let i = 0; i < 500; i++) await get(`/app-logo/l${i}`, { cookie: alice });
  calls.length = 0;
  await get("/app-logo/l499", { cookie: alice });
  await get("/app-logo/slack", { cookie: alice });
  assert.deepEqual(calls, ["slack"], "the oldest was evicted, the newest kept");
});

// ---- the entry point (`node server.mjs`), with the built agent stubbed out ----

const PROJECT_STUB = `export async function createProjectServer() {
  return { node: { emit() {} }, close: async () => {
    // A close that never finishes, holding the process open as live sessions would.
    if (process.env.STUB_HANG) await new Promise(() => setInterval(() => {}, 1000));
  } };
}`;
const HOOK = `import { registerHooks } from "node:module";
registerHooks({ resolve: (spec, ctx, next) => spec === "@alexkroman1/aai-cli/start"
  ? { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(PROJECT_STUB)}`)}, shortCircuit: true }
  : next(spec, ctx) });`;

/** Starts `node server.mjs`, waits for it to listen, sends `signals`, resolves its exit code. */
function runMain(signals, extraEnv = {}) {
  const child = spawn(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(HOOK)}`, "server.mjs"],
    {
      cwd: import.meta.dirname,
      env: {
        PATH: process.env.PATH,
        NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE,
        SESSION_SECRET: SECRET,
        HOST: "127.0.0.1",
        ALLOW_DEV_LOGIN: "1",
        PORT: "0",
        ...extraEnv,
      },
    },
  );
  let out = "";
  let sent = 0;
  child.stdout.on("data", (d) => {
    out += d;
    // One signal once it listens, the next once it has started shutting down.
    const ready = [/assembly-agent on http:\/\/127\.0\.0\.1:0/, /shutting down/];
    while (sent < signals.length && ready[sent].test(out)) child.kill(signals[sent++]);
  });
  return new Promise((r) => child.on("exit", (code) => r({ code, out })));
}

test("node server.mjs listens, and a SIGTERM shuts it down cleanly", async () => {
  const { code, out } = await runMain(["SIGTERM"]);
  assert.equal(code, 0);
  assert.match(out, /shutting down/);
});

test("a second Ctrl-C exits at once when shutdown hangs", async () => {
  const { code, out } = await runMain(["SIGINT", "SIGINT"], { STUB_HANG: "1" });
  assert.equal(code, 1);
  assert.match(out, /shutting down/);
});

// --- Artifacts: one user's own files, sandboxed ---------------------------------------------

test("an artifact is served to its owner only, sandboxed, read by the signed-in user's id", async () => {
  const mine = tenantId(ALICE);
  supa.artifacts = [
    { client_id: mine, slug: "trip-planner", extension: "html", content: "<h1>Trip</h1>" },
    { client_id: "u_someone_else", slug: "theirs", extension: "html", content: "<h1>No</h1>" },
  ];
  supa.artifactReads = [];
  const res = await get("/artifacts/trip-planner.html?client=u_someone_else", { cookie: alice });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(res.headers.get("content-security-policy"), /^sandbox allow-scripts/);
  assert.match(res.headers.get("content-security-policy"), /default-src 'none'/);
  assert.ok(!res.headers.get("content-security-policy").includes("allow-same-origin"));
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("content-disposition"), null);
  assert.equal(await res.text(), "<h1>Trip</h1>");
  assert.deepEqual(supa.artifactReads[0], {
    query: {
      client_id: `eq.${mine}`,
      slug: "eq.trip-planner",
      select: "extension,content",
      limit: "1",
    },
    key: "sb_secret_test",
  });
  // Someone else's slug is simply not theirs.
  assert.equal((await get("/artifacts/theirs.html", { cookie: alice })).status, 404);
  // Signed out: never read.
  assert.equal((await get("/artifacts/trip-planner.html")).status, 401);
});

test("an artifact that isn't HTML is shown as text, and downloads as what it is", async () => {
  const mine = tenantId(ALICE);
  supa.artifacts = [
    { client_id: mine, slug: "quotes", extension: "csv", content: "a,b\n1,2\n" },
    { client_id: mine, slug: "notes", extension: "srt", content: "1\n" },
    { client_id: mine, slug: "page", extension: "html", content: "<p>x</p>" },
  ];
  const shown = await get("/artifacts/quotes.csv", { cookie: alice });
  assert.equal(shown.headers.get("content-type"), "text/plain; charset=utf-8");
  const saved = await get("/artifacts/quotes.csv?download=1", { cookie: alice });
  assert.equal(saved.headers.get("content-type"), "text/csv; charset=utf-8");
  assert.equal(saved.headers.get("content-disposition"), 'attachment; filename="quotes.csv"');
  assert.equal(await saved.text(), "a,b\n1,2\n");
  const other = await get("/artifacts/notes?download=1", { cookie: alice });
  assert.equal(other.headers.get("content-type"), "text/plain; charset=utf-8");
  const page = await get("/artifacts/page.html?download=1", { cookie: alice });
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(page.headers.get("content-security-policy"), /^sandbox/);
});

test("a bad artifact path, one still empty, or a Supabase failure never serves a file", async () => {
  const mine = tenantId(ALICE);
  supa.artifacts = [{ client_id: mine, slug: "building", extension: "html", content: "" }];
  supa.artifactReads = [];
  for (const path of ["/artifacts/", "/artifacts/Bad_Slug", "/artifacts/a/b", "/artifacts/-x"]) {
    assert.equal((await get(path, { cookie: alice })).status, 404, path);
  }
  assert.deepEqual(supa.artifactReads, []);
  const empty = await get("/artifacts/building.html", { cookie: alice });
  assert.equal(empty.status, 404);
  assert.equal(await empty.text(), "No such artifact.");
  const res = await get("/artifacts/broken", { cookie: alice });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "server error" });
});
