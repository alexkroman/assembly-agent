import assert from "node:assert/strict";
import http from "node:http";
import { after, before, mock, test } from "node:test";
import { createSessions, readCookie, SESSION_COOKIE, tenantId, withTenant } from "./auth.mjs";
import { createServer } from "./server.mjs";

const SECRET = "x".repeat(40);
const ALICE = "11111111-2222-3333-4444-555555555555";
const BOB = "99999999-8888-7777-6666-555555555555";

// Stands in for the agent's server: echoes the URL it was handed (so the forced
// ?client= is visible), and accepts any WebSocket upgrade, echoing the URL too.
const inner = http.createServer((req, res) => res.end(`agent:${req.url}`));
inner.on("upgrade", (req, socket) =>
  socket.end(
    "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n" +
      `x-url: ${req.url}\r\n\r\n`,
  ),
);

// A fake Supabase OAuth: the "code" IS the user id, the state must round-trip.
const oauth = {
  async start(redirectTo) {
    return {
      url: `https://auth.example/authorize?redirect_to=${encodeURIComponent(redirectTo)}`,
      state: "pkce-state",
    };
  },
  async finish(code, state) {
    if (state !== "pkce-state") throw new Error("state lost");
    return { id: code, email: `${code.slice(0, 4)}@example.com` };
  },
};

let base;
let server;
before(async () => {
  ({ server } = await createServer({
    env: { SESSION_SECRET: SECRET, HOST: "127.0.0.1" },
    agent: inner,
    oauth,
  }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const get = (path, headers = {}) => fetch(`${base}${path}`, { redirect: "manual", headers });
const cookiesOf = (res) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

/** The full sign-in: /auth/start → (provider) → /auth/callback?code=<user id>. */
async function signIn(userId) {
  const start = await get("/auth/start");
  assert.equal(start.status, 302);
  assert.match(start.headers.get("location"), /^https:\/\/auth\.example\/authorize/);
  const pkce = cookiesOf(start);
  const done = await get(`/auth/callback?code=${userId}`, { cookie: pkce });
  assert.equal(done.status, 302);
  assert.equal(done.headers.get("location"), "/");
  const session = done.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  assert.ok(session, "a session cookie is set");
  assert.match(session, /HttpOnly/);
  assert.match(session, /SameSite=Lax/);
  return session.split(";")[0];
}

function upgrade(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${path}`, {
      headers: { connection: "upgrade", upgrade: "websocket", ...headers },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode, url: res.headers["x-url"] });
    });
    req.on("response", (res) => resolve({ status: res.statusCode }));
    req.on("error", reject);
    req.end();
  });
}

test("tenant ids are the Supabase uuid, prefixed and dash-free", () => {
  assert.equal(tenantId(ALICE), "u_11111111222233334444555555555555");
  assert.throws(() => tenantId("../etc"), /not a Supabase user id/);
});

test("refuses to start without a real SESSION_SECRET", () => {
  assert.throws(() => createSessions("short"), /SESSION_SECRET/);
});

test("refuses dev login on a public interface", async () => {
  await assert.rejects(
    createServer({
      env: { SESSION_SECRET: SECRET, HOST: "0.0.0.0", ALLOW_DEV_LOGIN: "1" },
      agent: inner,
      oauth,
    }),
    /ALLOW_DEV_LOGIN/,
  );
});

test("signed out: the page redirects to /login, the API is 401, the agent is never reached", async () => {
  const page = await get("/", { accept: "text/html" });
  assert.equal(page.status, 302);
  assert.equal(page.headers.get("location"), "/login");
  const api = await get("/api/memory");
  assert.equal(api.status, 401);
  assert.doesNotMatch(await api.text(), /agent:/);
  assert.equal((await upgrade("/websocket")).status, 401);
});

test("the login page offers AssemblyAI sign-in and no dev login", async () => {
  const html = await (await get("/login")).text();
  assert.match(html, /Sign in with AssemblyAI/);
  assert.doesNotMatch(html, /Local dev sign-in/);
  assert.equal(
    (await fetch(`${base}/auth/dev`, { method: "POST", redirect: "manual" })).status,
    401,
  );
});

test("a callback without the PKCE cookie is refused", async () => {
  const res = await get(`/auth/callback?code=${ALICE}`);
  assert.equal(res.status, 302);
  assert.match(res.headers.get("location"), /^\/login\?error=/);
  assert.equal(
    res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`)),
    false,
  );
});

test("a provider error is shown, escaped, on the login page", async () => {
  const res = await get("/auth/callback?error=access_denied&error_description=%3Cscript%3Ex");
  const html = await (await get(res.headers.get("location"))).text();
  assert.doesNotMatch(html, /<script>x/);
  assert.match(html, /&#60;script&#62;x/);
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

test("two users never share an id", async () => {
  const [a, b] = [await signIn(ALICE), await signIn(BOB)];
  const ra = await (await get("/api/profile", { cookie: a })).text();
  const rb = await (await get("/api/profile", { cookie: b })).text();
  assert.notEqual(ra, rb);
});

test("a forged or edited session cookie is refused", async () => {
  const alice = await signIn(ALICE);
  const value = alice.split("=")[1];
  const [, exp, sig] = decodeURIComponent(value).split(".");
  const forged = `${SESSION_COOKIE}=${encodeURIComponent(["u_99999999888877776666555555555555", exp, sig].join("."))}`;
  assert.equal((await get("/api/profile", { cookie: forged })).status, 401);
  assert.equal((await get("/api/profile", { cookie: `${SESSION_COOKIE}=garbage` })).status, 401);
});

test("an expired session is refused", () => {
  let t = Date.now();
  const s = createSessions(SECRET, () => t);
  const v = s.issue("u_abc");
  assert.equal(s.verify(v)?.tenant, "u_abc");
  t += 31 * 86_400 * 1000;
  assert.equal(s.verify(v), undefined);
});

test("public paths reach the agent with any claimed client stripped", async () => {
  assert.equal(await (await get("/health?client=u_x")).text(), "agent:/health");
  const hook = await fetch(`${base}/api/composio/webhook?client=u_x`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(await hook.text(), "agent:/api/composio/webhook");
});

test("logout clears the cookie and the page's stored state", async () => {
  const res = await get("/logout");
  assert.match(res.headers.get("set-cookie"), new RegExp(`${SESSION_COOKIE}=; .*Max-Age=0`));
  assert.match(await res.text(), /sessionStorage\.clear\(\)/);
});

test("a malformed cookie or URL is refused, and the server stays up", async () => {
  const bad = `${SESSION_COOKIE}=%E0%A4%A`;
  assert.equal((await get("/api/profile", { cookie: bad })).status, 401);
  assert.equal((await upgrade("/websocket", { cookie: bad })).status, 401);
  const weird = await new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, path: "//%%30%30" });
    req.on("response", (res) => resolve(res.statusCode));
    req.on("error", () => resolve("error"));
    req.end();
  });
  assert.notEqual(weird, "error");
  assert.equal((await get("/health")).status, 200);
});

test("a signed-in user's malformed WebSocket path is refused, and the server stays up", async () => {
  // The refusal is logged (server.mjs's upgrade catch), not thrown: keep it off the output.
  const logged = mock.method(console, "error", () => {});
  const alice = await signIn(ALICE);
  const ws = await upgrade("//%%30%30", { cookie: alice });
  logged.mock.restore();
  assert.equal(ws.status, 400);
  assert.equal(logged.mock.calls[0].arguments[0], "upgrade error");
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
  assert.equal((await get("/app-logo/..%2Fsecret", { cookie: alice })).status, 400);
  assert.equal((await get("/app-logo/Bad.Slug", { cookie: alice })).status, 400);
});

test("the SDK's workflow API is closed, even to a signed-in user", async () => {
  const alice = await signIn(ALICE);
  for (const path of [
    "/workflows",
    "/workflows/runs",
    "/workflows/runs/wrun_1",
    "/workflows/runs/wrun_1/events",
  ]) {
    const res = await get(path, { cookie: alice });
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(await res.text(), /agent:/);
  }
  const post = await fetch(`${base}/workflows/runs`, {
    method: "POST",
    headers: { cookie: alice, "content-type": "application/json" },
    body: JSON.stringify({ workflow: "appJob", input: { clientId: "u_someone_else", task: "x" } }),
  });
  assert.equal(post.status, 404);
  // A separator hidden from one parser: refused outright.
  for (const path of ["/workflows%2Fruns", "/x%5c..%5cworkflows/runs"]) {
    assert.equal((await get(path, { cookie: alice })).status, 400, path);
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

test("a doubled slash can't smuggle a path past the check", async () => {
  const alice = await signIn(ALICE);
  const res = await new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port: server.address().port,
      path: "//workflows/runs",
      headers: { cookie: alice },
    });
    req.on("response", (r) => {
      let body = "";
      r.on("data", (c) => {
        body += c;
      });
      r.on("end", () => resolve({ status: r.statusCode, body }));
    });
    req.end();
  });
  // Whatever it parses to, the agent never sees /workflows… and gets the path we checked.
  assert.doesNotMatch(res.body, /agent:\/workflows/);
});

test("withTenant overwrites and keeps the rest", () => {
  assert.equal(withTenant("/a?client=evil&x=1", "u_me"), "/a?client=u_me&x=1");
  assert.equal(readCookie("a=1; aa_session=v%3D; b=2", "aa_session"), "v=");
});

test("dev login works only when enabled on loopback", async () => {
  const { server: dev } = await createServer({
    env: { SESSION_SECRET: SECRET, HOST: "127.0.0.1", ALLOW_DEV_LOGIN: "1" },
    agent: inner,
  });
  await new Promise((r) => dev.listen(0, "127.0.0.1", r));
  const devBase = `http://127.0.0.1:${dev.address().port}`;
  const res = await fetch(`${devBase}/auth/dev`, { method: "POST", redirect: "manual" });
  assert.equal(res.status, 303);
  const c = res.headers.getSetCookie()[0].split(";")[0];
  assert.equal(
    await (await fetch(`${devBase}/api/x`, { headers: { cookie: c } })).text(),
    "agent:/api/x?client=u_dev",
  );
  dev.close();
});

test("signing in saves the account's email as the profile email, never overwriting one", async () => {
  const writes = [];
  const pg = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      writes.push({ url: req.url, prefer: req.headers.prefer, body: JSON.parse(body) });
      res.writeHead(201).end();
    });
  });
  await new Promise((r) => pg.listen(0, "127.0.0.1", r));
  const { server: s } = await createServer({
    env: {
      SESSION_SECRET: SECRET,
      HOST: "127.0.0.1",
      SUPABASE_URL: `http://127.0.0.1:${pg.address().port}`,
      SUPABASE_SECRET_KEY: "sb_secret_test",
    },
    agent: inner,
    oauth,
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const at = `http://127.0.0.1:${s.address().port}`;
  const start = await fetch(`${at}/auth/start`, { redirect: "manual" });
  const pkce = start.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const done = await fetch(`${at}/auth/callback?code=${ALICE}`, {
    redirect: "manual",
    headers: { cookie: pkce },
  });
  assert.equal(done.status, 302);
  assert.deepEqual(writes, [
    {
      url: "/rest/v1/profile?on_conflict=client_id,key",
      prefer: "resolution=ignore-duplicates,return=minimal",
      body: { client_id: tenantId(ALICE), key: "email", value: "1111@example.com" },
    },
  ]);
  s.close();
  pg.close();
});
