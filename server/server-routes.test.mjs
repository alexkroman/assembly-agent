// The server's edges, past the happy path in server.test.mjs: the real Supabase OAuth
// round trip (supabase-js's PKCE verifier carried in the SDK's signed flow cookie, never
// readable by the browser), sign-in failures that must land on /login without a session,
// the profile email saved on sign-in, and the app-logo proxy (cached, image-only,
// size-capped).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import { dirname } from "node:path";
import { after, afterEach, before, mock, test } from "node:test";
import { loginPage, tenantId } from "./auth.mjs";
import { createGate } from "./server.mjs";
import { ALICE, client, cookiesOf, SECRET, serve } from "./test-helpers.mjs";

const SESSION_COOKIE = "aa_session";
const sessionOf = (res) =>
  res.headers
    .getSetCookie()
    .find((c) => c.startsWith(`${SESSION_COOKIE}=`) && !c.includes("Max-Age=0"));

/** Listens on a free local port; resolves the server's base URL. */
async function listen(server) {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${server.address().port}`;
}

// A stand-in for Supabase: GoTrue's PKCE token exchange, and PostgREST's profile upsert.
// Code "bad" is refused; code "noemail" signs in a user without an email.
const supa = { tokens: [], profiles: [], profileStatus: 201 };
const supabase = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    const body = raw ? JSON.parse(raw) : {};
    if (req.url.startsWith("/rest/v1/profile")) {
      supa.profiles.push({ url: decodeURIComponent(req.url), prefer: req.headers.prefer, body });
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

let srv;
let supabaseUrl;
let alice;
let get;

before(async () => {
  supabaseUrl = await listen(supabase);
  srv = await serve(
    createGate({
      env: {
        SESSION_SECRET: SECRET,
        HOST: "127.0.0.1",
        SUPABASE_URL: `${supabaseUrl}/`,
        SUPABASE_ANON_KEY: "anon",
        SUPABASE_SECRET_KEY: "sb_secret_test",
        PUBLIC_URL: "https://agent.example/",
      },
    }),
  );
  ({ get } = client(srv.base));
  mock.method(console, "warn", () => {});
  alice = sessionOf(await callback(ALICE)).split(";")[0];
});
after(() => {
  srv.close();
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
  assert.equal(to.searchParams.get("scopes"), "openid email profile offline_access aai:api");
  const flow = start.headers.getSetCookie()[0];
  assert.match(flow, /^aa_session_flow=.+; Path=\/auth; .*HttpOnly/);
  assert.match(flow, /Secure/);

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
  // The flow cookie is spent.
  assert.ok(done.headers.getSetCookie().some((c) => /^aa_session_flow=; .*Max-Age=0/.test(c)));
  const me = await get("/api/x", { cookie: sessionOf(done).split(";")[0] });
  assert.equal(await me.text(), `agent:/api/x?client=${tenantId(ALICE)}`);
});

test("a code Supabase refuses lands on /login, with no session", async () => {
  const err = mock.method(console, "error", () => {});
  const res = await callback("bad");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/login?error=failed");
  assert.equal(sessionOf(res), undefined);
  assert.match(String(err.mock.calls[0].arguments[1]), /code used/);
});

test("a tampered flow cookie fails sign-in instead of crashing", async () => {
  const res = await get(`/auth/callback?code=${ALICE}`, { cookie: "aa_session_flow=not-a-ticket" });
  assert.match(res.headers.get("location"), /^\/login\?error=expired/);
  assert.equal(sessionOf(res), undefined);
});

test("the account email is saved lowercased, never overwriting one; a missing email or a failed save never blocks sign-in", async () => {
  const warn = mock.method(console, "warn", () => {});
  supa.profiles.length = 0;
  assert.ok(sessionOf(await callback(ALICE)));
  assert.deepEqual(supa.profiles, [
    {
      url: "/rest/v1/profile?on_conflict=client_id,key",
      prefer: "resolution=ignore-duplicates",
      body: { client_id: tenantId(ALICE), key: "email", value: "alice@example.com" },
    },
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

test("a failing provider at /auth/start sends the user back to /login", async () => {
  const err = mock.method(console, "error", () => {});
  const oauth = {
    start: async () => {
      throw new Error("provider down");
    },
    finish: async () => ({ user: "u_x" }),
  };
  const s = await serve(createGate({ env: { SESSION_SECRET: SECRET, HOST: "127.0.0.1" }, oauth }));
  const res = await fetch(`${s.base}/auth/start`, { redirect: "manual" });
  assert.equal(res.headers.get("location"), "/login?error=failed");
  assert.equal(err.mock.calls[0].arguments[0], "sign-in error");
  await s.close();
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

test("the login page escapes what it's handed", () => {
  const html = loginPage('<b>"x"</b>', { startUrl: "/auth/start?next=%2F&a=1" });
  assert.match(html, /&#60;b&#62;&#34;x&#34;&#60;\/b&#62;/);
  assert.match(html, /href="\/auth\/start\?next=%2F&#38;a=1"/);
});

// ---- the entry point (`node server.mjs`), with the SDK's start stubbed out ----

const START_STUB = `export async function executeStart(options) {
  console.log(JSON.stringify({ cwd: options.cwd, gate: Object.keys(options.gate).sort() }));
}`;
const HOOK = `import { registerHooks } from "node:module";
registerHooks({ resolve: (spec, ctx, next) => spec === "@alexkroman1/aai-cli/start"
  ? { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(START_STUB)}`)}, shortCircuit: true }
  : next(spec, ctx) });`;

test("node server.mjs starts the built agent behind the gate", async () => {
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
      },
    },
  );
  let out = "";
  child.stdout.on("data", (d) => {
    out += d;
  });
  const code = await new Promise((r) => child.on("exit", r));
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), {
    cwd: dirname(import.meta.dirname),
    gate: ["anonymous", "handle", "identify", "public"],
  });
});
