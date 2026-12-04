import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { tenantId } from "./auth.mjs";
import {
  createGate,
  createKeys,
  KEY_UNAVAILABLE,
  NOT_CONNECTED,
  sessionCredentials,
} from "./server.mjs";
import { ALICE, client, cookiesOf, raw, SECRET, serve } from "./test-helpers.mjs";

const BOB = "99999999-8888-7777-6666-555555555555";
const SESSION_COOKIE = "aa_session";

// A fake OAuth provider: the "code" IS the user id, and `carry` must round-trip.
const oauth = {
  echoesState: false,
  start: async (redirectTo) => ({
    url: `https://auth.example/authorize?redirect_to=${encodeURIComponent(redirectTo)}`,
    carry: "pkce-state",
  }),
  async finish(code, { carry }) {
    if (carry !== "pkce-state") throw new Error("state lost");
    return { user: tenantId(code), profile: { email: `${code.slice(0, 4)}@example.com` } };
  },
};

let srv;
let get;
let upgrade;
before(async () => {
  srv = await serve(createGate({ env: { SESSION_SECRET: SECRET, HOST: "127.0.0.1" }, oauth }));
  ({ get, upgrade } = client(srv.base));
});
after(() => srv.close());

/** The full sign-in: /auth/start → (provider) → /auth/callback?code=<user id>. */
async function signIn(userId) {
  const start = await get("/auth/start");
  assert.equal(start.status, 302);
  assert.match(start.headers.get("location"), /^https:\/\/auth\.example\/authorize/);
  const done = await get(`/auth/callback?code=${userId}`, { cookie: cookiesOf(start) });
  assert.equal(done.status, 302);
  assert.equal(done.headers.get("location"), "/");
  const session = done.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(session, "a session cookie is set");
  assert.match(session, /HttpOnly/);
  assert.match(session, /SameSite=Lax/);
  return session.split(";")[0];
}

test("tenant ids are the Supabase uuid, prefixed and dash-free", () => {
  assert.equal(tenantId(ALICE), "u_11111111222233334444555555555555");
  assert.throws(() => tenantId("../etc"), /not a Supabase user id/);
});

test("refuses to start without a real SESSION_SECRET", () => {
  assert.throws(() => createGate({ env: { SESSION_SECRET: "short" }, oauth }), /SESSION_SECRET/);
});

test("refuses dev login on a public interface", () => {
  assert.throws(
    () =>
      createGate({ env: { SESSION_SECRET: SECRET, HOST: "0.0.0.0", ALLOW_DEV_LOGIN: "1" }, oauth }),
    /ALLOW_DEV_LOGIN/,
  );
});

test("without SUPABASE_URL and SUPABASE_ANON_KEY, and no dev login, the server won't start", () => {
  assert.throws(
    () => createGate({ env: { SESSION_SECRET: SECRET, SUPABASE_URL: "http://x" } }),
    /Sign-in needs SUPABASE_URL and SUPABASE_ANON_KEY/,
  );
});

test("signed out: the page redirects to /login, the API is 401, the agent is never reached", async () => {
  const page = await get("/", { accept: "text/html" });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/login?next=%2F");
  const api = await get("/api/memory");
  assert.equal(api.status, 401);
  assert.doesNotMatch(await api.text(), /agent:/);
  assert.equal((await upgrade("/websocket")).status, 401);
});

test("the login page offers AssemblyAI sign-in, carries `next`, and has no dev login", async () => {
  const html = await (await get("/login?next=%2Fapps")).text();
  assert.match(html, /Sign in with AssemblyAI/);
  assert.match(html, /href="\/auth\/start\?next=%2Fapps"/);
  assert.doesNotMatch(html, /Local dev sign-in/);
  const dev = await fetch(`${srv.base}/auth/dev`, { method: "POST", redirect: "manual" });
  assert.equal(dev.status, 401);
});

test("a callback without the flow cookie is refused", async () => {
  const res = await get(`/auth/callback?code=${ALICE}`);
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location"), /^\/login\?error=expired/);
  assert.equal(
    res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`)),
    false,
  );
});

test("a provider's error text is never reflected on the login page", async () => {
  const res = await get("/auth/callback?error=access_denied&error_description=%3Cscript%3Ex");
  const html = await (await get(res.headers.get("location"))).text();
  assert.doesNotMatch(html, /script/);
  assert.match(html, /Sign-in expired, try again\./);
});

test("every request carries the signed-in user's id, whatever the browser claims", async () => {
  const alice = await signIn(ALICE);
  const res = await get("/api/memory?client=u_99999999888877776666555555555555", { cookie: alice });
  assert.equal(await res.text(), "agent:/api/memory?client=u_11111111222233334444555555555555");
});

test("the WebSocket carries it too", async () => {
  const bob = await signIn(BOB);
  const ws = await upgrade("/websocket?client=u_11111111222233334444555555555555&sessionId=abc", {
    cookie: bob,
  });
  assert.equal(ws.status, 101);
  const params = new URL(ws.url, "http://x").searchParams;
  assert.equal(params.get("client"), "u_99999999888877776666555555555555");
  assert.equal(params.get("sessionId"), "abc");
});

test("a forged or edited session cookie is refused", async () => {
  const alice = await signIn(ALICE);
  const value = alice.slice(SESSION_COOKIE.length + 1);
  const edited = `${SESSION_COOKIE}=${value.slice(0, -2)}${value.endsWith("A") ? "B" : "A"}`;
  assert.equal((await get("/api/profile", { cookie: edited })).status, 401);
  assert.equal((await get("/api/profile", { cookie: `${SESSION_COOKIE}=garbage` })).status, 401);
});

test("the composio webhook is public, with any claimed client stripped", async () => {
  const hook = await fetch(`${srv.base}/api/composio/webhook?client=u_x`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(await hook.text(), "agent:/api/composio/webhook");
});

test("logout clears the cookie and the page's stored state", async () => {
  const res = await get("/logout", { "sec-fetch-site": "same-origin" });
  assert.match(res.headers.get("set-cookie"), new RegExp(`${SESSION_COOKIE}=; .*Max-Age=0`));
  assert.equal(res.headers.get("clear-site-data"), '"storage"');
});

test("a malformed cookie or URL is refused, and the server stays up", async () => {
  const bad = `${SESSION_COOKIE}=%E0%A4%A`;
  assert.equal((await get("/api/profile", { cookie: bad })).status, 401);
  assert.equal((await upgrade("/websocket", { cookie: bad })).status, 401);
  const alice = await signIn(ALICE);
  assert.equal((await raw(srv.port, "//%%30%30", { cookie: alice })).status, 400);
  assert.equal((await get("/health")).status, 200);
});

test("a malformed duplicate cookie doesn't hide the real one", async () => {
  const alice = await signIn(ALICE);
  const both = `${SESSION_COOKIE}=%E0%A4%A; ${alice}`;
  assert.equal((await get("/api/profile", { cookie: both })).status, 200);
});

test("app logos are proxied for signed-in users only, and only by slug", async () => {
  assert.equal((await get("/app-logo/gmail")).status, 401);
  const alice = await signIn(ALICE);
  assert.equal((await get("/app-logo/Bad.Slug", { cookie: alice })).status, 400);
});

test("the SDK's workflow API is closed, even to a signed-in user", async () => {
  const alice = await signIn(ALICE);
  for (const path of ["/workflows", "/workflows/runs", "/workflows/runs/wrun_1/events"]) {
    const res = await get(path, { cookie: alice });
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(await res.text(), /agent:/);
    // An upgrade there is refused: a 404 or a dropped socket, never a 101.
    const ws = await upgrade(path, { cookie: alice }).catch(() => ({ status: "dropped" }));
    assert.notEqual(ws.status, 101, path);
  }
  const post = await fetch(`${srv.base}/workflows/runs`, {
    method: "POST",
    headers: { cookie: alice, "content-type": "application/json" },
    body: JSON.stringify({ workflow: "appJob", input: { clientId: "u_someone_else", task: "x" } }),
  });
  assert.equal(post.status, 404);
  // A separator hidden from one parser, or a doubled slash: refused outright.
  for (const path of ["/workflows%2Fruns", "/x%5c..%5cworkflows/runs", "//workflows/runs"]) {
    const res = await raw(srv.port, path, { cookie: alice });
    assert.equal(res.status, 400, path);
    assert.doesNotMatch(res.body, /agent:/);
  }
});

test("an encoded slash in a QUERY value is data, not a separator", async () => {
  const alice = await signIn(ALICE);
  const res = await get("/api/memory/file?path=memory%2F2026-12-01.md", { cookie: alice });
  assert.equal(res.status, 200);
  assert.match(
    await res.text(),
    /^agent:\/api\/memory\/file\?path=memory%2F2026-12-01\.md&client=u_/,
  );
});

test("an agent that throws gets a 500; the server stays up", async () => {
  const s = await serve(
    createGate({ env: { SESSION_SECRET: SECRET, HOST: "127.0.0.1", ALLOW_DEV_LOGIN: "1" } }),
    () => {
      throw new Error("agent bug");
    },
  );
  const dev = await fetch(`${s.base}/auth/dev`, {
    method: "POST",
    redirect: "manual",
    headers: { origin: s.base },
  });
  const cookie = cookiesOf(dev);
  assert.equal((await fetch(`${s.base}/boom`, { headers: { cookie } })).status, 500);
  assert.equal((await fetch(`${s.base}/login`)).status, 200);
  await s.close();
});

test("dev login works only when enabled on loopback, signing in as u_dev", async () => {
  const s = await serve(
    createGate({ env: { SESSION_SECRET: SECRET, HOST: "localhost", ALLOW_DEV_LOGIN: "1" } }),
  );
  assert.match(await (await fetch(`${s.base}/login`)).text(), /Local dev sign-in/);
  const start = await fetch(`${s.base}/auth/start`, { redirect: "manual" });
  assert.equal(start.headers.get("location"), "/login?error=unconfigured");
  const res = await fetch(`${s.base}/auth/dev`, {
    method: "POST",
    redirect: "manual",
    headers: { origin: s.base },
  });
  assert.equal(res.status, 303);
  const cookie = cookiesOf(res);
  assert.equal(
    await (await fetch(`${s.base}/api/x`, { headers: { cookie } })).text(),
    "agent:/api/x?client=u_dev",
  );
  await s.close();
});

// ─── each user's own AssemblyAI key ────────────────────────────────────────────

/** A fake key store recording what sign-in and sign-out asked of it. */
function recordingKeys({ fails = false } = {}) {
  const calls = [];
  return {
    calls,
    async connect(tenant, tokens) {
      calls.push(["connect", tenant, tokens.accessToken, tokens.refreshToken]);
      if (fails) throw new Error("exchange refused");
    },
    async disconnect(tenant) {
      calls.push(["disconnect", tenant]);
      if (fails) throw new Error("revoke refused");
    },
    keyFor: async (tenant) => (tenant === tenantId(ALICE) ? "alice-key" : undefined),
  };
}

/** The fake provider, also passing AssemblyAI's tokens through as Supabase does. */
const tokenOauth = {
  ...oauth,
  async finish(code, ctx) {
    const done = await oauth.finish(code, ctx);
    return { ...done, profile: { ...done.profile, accessToken: "at-1", refreshToken: "rt-1" } };
  },
};

async function signedInVia(gate, userId) {
  const s = await serve(gate);
  const c = client(s.base);
  const start = await c.get("/auth/start");
  const done = await c.get(`/auth/callback?code=${userId}`, { cookie: cookiesOf(start) });
  return { s, c, done, cookie: cookiesOf(done) };
}

test("sign-in trades the user's AssemblyAI tokens for their key; sign-out revokes it", async () => {
  const keys = recordingKeys();
  const env = { SESSION_SECRET: SECRET, HOST: "127.0.0.1" };
  const { s, c, cookie } = await signedInVia(createGate({ env, oauth: tokenOauth, keys }), ALICE);
  try {
    assert.deepEqual(keys.calls, [["connect", tenantId(ALICE), "at-1", "rt-1"]]);
    const out = await c.get("/logout", { cookie, "sec-fetch-site": "same-origin" });
    assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
    // onSignOut runs after the response: wait for it.
    for (let i = 0; i < 50 && keys.calls.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.deepEqual(keys.calls[1], ["disconnect", tenantId(ALICE)]);
  } finally {
    await s.close();
  }
});

test("a key that cannot be made or revoked never blocks sign-in or out; no tokens, no exchange", async () => {
  const env = { SESSION_SECRET: SECRET, HOST: "127.0.0.1" };
  const failing = recordingKeys({ fails: true });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const a = await signedInVia(createGate({ env, oauth: tokenOauth, keys: failing }), ALICE);
    assert.equal(a.done.status, 302);
    assert.equal(a.done.headers.get("location"), "/");
    const out = await a.c.get("/logout", { cookie: a.cookie, "sec-fetch-site": "same-origin" });
    assert.match(out.headers.get("set-cookie"), /Max-Age=0/);
    for (let i = 0; i < 50 && failing.calls.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.deepEqual(failing.calls[1], ["disconnect", tenantId(ALICE)]);
    await a.s.close();
  } finally {
    console.warn = warn;
  }
  const tokenless = recordingKeys();
  const b = await signedInVia(createGate({ env, oauth, keys: tokenless }), BOB);
  assert.equal(b.done.status, 302);
  assert.deepEqual(tokenless.calls, []);
  await b.s.close();
});

test("a session runs on its user's own key, the dev sign-in on .env's; anyone else is refused", async () => {
  const lookup = sessionCredentials(recordingKeys());
  const alice = await lookup(tenantId(ALICE));
  assert.deepEqual(alice, { keys: { ASSEMBLYAI_API_KEY: "alice-key" } });
  // The same key is the same answer, so the SDK reuses the models built on it.
  assert.equal(await lookup(tenantId(ALICE)), alice);
  // No key: refused with the reason, never run on the operator's.
  assert.deepEqual(await lookup(tenantId(BOB)), { refuse: NOT_CONNECTED });
  assert.match(NOT_CONNECTED, /sign in again/i);
  assert.equal(await lookup("u_dev"), undefined);
});

test("a signed-in user with no key is sent through sign-in once, to make one", async () => {
  const env = { SESSION_SECRET: SECRET, HOST: "127.0.0.1" };
  const keys = recordingKeys();
  const bob = await signedInVia(createGate({ env, oauth, keys }), BOB);
  const page = (path, cookie = bob.cookie) => bob.c.get(path, { cookie, accept: "text/html" });
  try {
    const sent = await page("/");
    assert.equal(sent.status, 302);
    assert.equal(sent.headers.get("location"), "/auth/start?next=%2F%3Fconnect%3D1");
    // Sign-in brings them back to `?connect=1`, where the page loads even with no key,
    // so an exchange that keeps failing never loops.
    const start = await bob.c.get("/auth/start?next=%2F%3Fconnect%3D1");
    const done = await bob.c.get(`/auth/callback?code=${BOB}`, { cookie: cookiesOf(start) });
    assert.equal(done.headers.get("location"), "/?connect=1");
    assert.notEqual((await page("/?connect=1")).status, 302);
    // Only the page: the API and the socket answer as ever.
    assert.equal(
      await (await bob.c.get("/api/x", { cookie: bob.cookie })).text(),
      `agent:/api/x?client=${tenantId(BOB)}`,
    );
  } finally {
    await bob.s.close();
  }
  // With a key, or a key store that cannot answer, the page just loads.
  const alice = await signedInVia(createGate({ env, oauth, keys }), ALICE);
  const down = { ...keys, keyFor: async () => Promise.reject(new Error("db down")) };
  const unread = await signedInVia(createGate({ env, oauth, keys: down }), BOB);
  try {
    for (const { c, cookie } of [alice, unread]) {
      assert.notEqual((await c.get("/", { cookie, accept: "text/html" })).status, 302);
    }
  } finally {
    await alice.s.close();
    await unread.s.close();
  }
});

test("a key that cannot be read refuses the session for now, and says so", async () => {
  const warned = [];
  const down = { keyFor: async () => Promise.reject(new Error("db down")) };
  const lookup = sessionCredentials(down, { warn: (...a) => warned.push(a) });
  assert.deepEqual(await lookup(tenantId(ALICE)), { refuse: KEY_UNAVAILABLE });
  assert.equal(warned.length, 1);
});

test("the key store needs the Connected App client and the Supabase secret key", () => {
  const all = {
    ASSEMBLYAI_OAUTH_CLIENT_ID: "cid",
    ASSEMBLYAI_OAUTH_CLIENT_SECRET: "secret",
    SUPABASE_URL: "http://supabase.test",
    SUPABASE_SECRET_KEY: "sb_secret_test",
  };
  assert.equal(typeof createKeys(all)?.keyFor, "function");
  // No Connected App: no per-user keys, everyone on `.env`'s.
  assert.equal(createKeys({ ...all, ASSEMBLYAI_OAUTH_CLIENT_ID: "" }), undefined);
  // A Connected App without the rest is a startup error naming what is missing.
  for (const missing of Object.keys(all).slice(1)) {
    assert.throws(() => createKeys({ ...all, [missing]: "" }), new RegExp(missing));
  }
});
