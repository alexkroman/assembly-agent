import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ConnectionError,
  createAssemblyAIOAuth,
  createKeyStore,
  renewalDue,
} from "./assemblyai-keys.mjs";

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 1);
const iso = (ms) => new Date(ms).toISOString();
const quiet = { warn() {}, error() {} };

/**
 * A fake AssemblyAI: the token endpoint and the two key routes. `script` decides each
 * answer; every request is recorded (method, path, the auth it carried, the form).
 */
function fakeAssemblyAI(script) {
  const calls = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    const form = init.body ? Object.fromEntries(new URLSearchParams(init.body)) : undefined;
    const call = { path: u.pathname, auth: init.headers.authorization, form };
    calls.push(call);
    const [status, body] = script(call);
    return new Response(body === undefined ? "" : JSON.stringify(body), { status });
  };
  const oauth = createAssemblyAIOAuth({ clientId: "cid", clientSecret: "secret", fetch });
  return { oauth, calls };
}

function memoryTable(rows = {}) {
  const data = new Map(Object.entries(rows));
  return {
    data,
    get: async (t) => data.get(t),
    put: async (row) => void data.set(row.client_id, { ...row }),
    // As PostgREST's conditional delete: with a refresh token, only the row holding it.
    delete: async (t, { refreshToken } = {}) => {
      if (refreshToken !== undefined && (data.get(t)?.refresh_token ?? null) !== refreshToken) {
        return;
      }
      data.delete(t);
    },
  };
}

test("connect trades the access token for the user's key and keeps the refresh token", async () => {
  const { oauth, calls } = fakeAssemblyAI(() => [
    200,
    {
      api_key: "key-1",
      api_key_expires_at: iso(T0 + 14 * DAY),
      api_key_rotates_at: iso(T0 + 12 * DAY),
    },
  ]);
  const table = memoryTable();
  const keys = createKeyStore({ oauth, table, now: () => T0 });
  await keys.connect("u_a", { accessToken: "at-1", refreshToken: "rt-1" });
  assert.deepEqual(calls, [
    { path: "/api/v2/oauth/api-key", auth: "Bearer at-1", form: undefined },
  ]);
  assert.equal(table.data.get("u_a").api_key, "key-1");
  assert.equal(table.data.get("u_a").refresh_token, "rt-1");
  assert.equal(await keys.keyFor("u_a"), "key-1");
  assert.equal(await keys.keyFor("u_b"), undefined);
});

test("a member the exchange forbids gets no key, and the reason", async () => {
  const { oauth } = fakeAssemblyAI(() => [403, { detail: "API access is disabled for this role" }]);
  const keys = createKeyStore({ oauth, table: memoryTable(), now: () => T0 });
  await assert.rejects(keys.connect("u_a", { accessToken: "at" }), (err) => {
    assert.ok(err instanceof ConnectionError);
    assert.equal(err.kind, "forbidden");
    assert.match(err.message, /disabled for this role/);
    return true;
  });
  assert.equal(await keys.keyFor("u_a"), undefined);
});

test("a due key still valid is answered at once and renewed once, in the background", async () => {
  const { oauth, calls } = fakeAssemblyAI((call) =>
    call.path === "/v1/oauth2/token"
      ? [200, { access_token: "at-2", refresh_token: "rt-2" }]
      : [200, { api_key: "key-2", api_key_expires_at: iso(T0 + 20 * DAY) }],
  );
  const table = memoryTable({
    u_a: {
      client_id: "u_a",
      api_key: "key-1",
      api_key_expires_at: iso(T0 + 2 * DAY),
      api_key_rotates_at: iso(T0 - 1000),
      refresh_token: "rt-1",
    },
  });
  const keys = createKeyStore({ oauth, table, now: () => T0 });
  const got = await Promise.all([keys.keyFor("u_a"), keys.keyFor("u_a"), keys.keyFor("u_a")]);
  // Nobody waited on AssemblyAI for a key they already had.
  assert.deepEqual(got, ["key-1", "key-1", "key-1"]);
  await keys.idle();
  assert.equal(await keys.keyFor("u_a"), "key-2");
  assert.deepEqual(
    calls.map((c) => c.path),
    ["/v1/oauth2/token", "/api/v2/oauth/api-key"],
  );
  assert.deepEqual(calls[0].form, {
    grant_type: "refresh_token",
    refresh_token: "rt-1",
    client_id: "cid",
    client_secret: "secret",
  });
  assert.equal(calls[1].auth, "Bearer at-2");
  // The rotated refresh token is the one kept.
  assert.equal(table.data.get("u_a").refresh_token, "rt-2");
  assert.equal(table.data.get("u_a").api_key, "key-2");
});

test("an expired key waits for its renewal", async () => {
  const { oauth } = fakeAssemblyAI((call) =>
    call.path === "/v1/oauth2/token"
      ? [200, { access_token: "at-2" }]
      : [200, { api_key: "key-2", api_key_expires_at: iso(T0 + 20 * DAY) }],
  );
  const table = memoryTable({
    u_a: {
      client_id: "u_a",
      api_key: "key-1",
      api_key_expires_at: iso(T0 - 1000),
      refresh_token: "rt-1",
    },
  });
  const keys = createKeyStore({ oauth, table, now: () => T0 });
  assert.equal(await keys.keyFor("u_a"), "key-2");
});

test("a user with no key is read once a minute, not once per call", async () => {
  const { oauth } = fakeAssemblyAI(() => [500, {}]);
  const table = memoryTable();
  let reads = 0;
  const get = table.get;
  table.get = async (t) => {
    reads++;
    return get(t);
  };
  let now = T0;
  const keys = createKeyStore({ oauth, table, now: () => now });
  assert.equal(await keys.keyFor("u_a"), undefined);
  assert.equal(await keys.keyFor("u_a"), undefined);
  assert.equal(reads, 1);
  now += 61 * 1000;
  await keys.keyFor("u_a");
  assert.equal(reads, 2);
});

test("with no rotation time, renewal is due two days before expiry", () => {
  assert.equal(renewalDue({ api_key_expires_at: iso(T0) }), T0 - 2 * DAY);
  assert.equal(renewalDue({ api_key_rotates_at: iso(T0), api_key_expires_at: iso(T0 + DAY) }), T0);
  assert.equal(renewalDue({}), Number.POSITIVE_INFINITY);
});

test("a refused refresh ends the connection: the user signs in again", async () => {
  const { oauth } = fakeAssemblyAI(() => [400, { error: "invalid_grant" }]);
  const table = memoryTable({
    u_a: { client_id: "u_a", api_key: "k", api_key_rotates_at: iso(T0 - 1), refresh_token: "rt" },
  });
  const keys = createKeyStore({ oauth, table, now: () => T0, log: quiet });
  // The key in hand (no expiry given) is still answered; the renewal ends it.
  assert.equal(await keys.keyFor("u_a"), "k");
  await keys.idle();
  assert.equal(table.data.has("u_a"), false);
  assert.equal(await keys.keyFor("u_a"), undefined);
});

test("a refusal of a stale token keeps the row another worker just renewed", async () => {
  const { oauth } = fakeAssemblyAI(() => [400, { error: "invalid_grant" }]);
  const renewed = { client_id: "u_a", api_key: "k-2", refresh_token: "rt-2" };
  const table = memoryTable({
    u_a: { client_id: "u_a", api_key: "k", api_key_rotates_at: iso(T0 - 1), refresh_token: "rt" },
  });
  // This worker read the row; another then renewed it (rotating rt to rt-2), so the
  // refresh with rt is refused here.
  const get = table.get;
  table.get = async (t) => {
    const row = await get(t);
    table.data.set(t, renewed);
    return row;
  };
  const keys = createKeyStore({ oauth, table, now: () => T0, log: quiet });
  assert.equal(await keys.keyFor("u_a"), "k");
  await keys.idle();
  assert.deepEqual(table.data.get("u_a"), renewed);
  // And the next read is the other worker's row, not a cached "no key".
  table.get = get;
  assert.equal(await keys.keyFor("u_a"), "k-2");
});

test("the same key back with its renewal due defers the next renewal to its expiry", async () => {
  const expires = iso(T0 + DAY);
  const { oauth, calls } = fakeAssemblyAI((call) =>
    call.path === "/v1/oauth2/token"
      ? [200, { access_token: "at" }]
      : [200, { api_key: "k", api_key_expires_at: expires, api_key_rotates_at: iso(T0 - 1) }],
  );
  const table = memoryTable({
    u_a: {
      client_id: "u_a",
      api_key: "k",
      api_key_expires_at: expires,
      api_key_rotates_at: iso(T0 - 1),
      refresh_token: "rt",
    },
  });
  let now = T0;
  const keys = createKeyStore({ oauth, table, now: () => now });
  assert.equal(await keys.keyFor("u_a"), "k");
  await keys.idle();
  assert.equal(calls.length, 2);
  // Stored, so every worker defers alike.
  assert.equal(table.data.get("u_a").api_key_rotates_at, expires);
  now = T0 + DAY / 2;
  assert.equal(await keys.keyFor("u_a"), "k");
  await keys.idle();
  assert.equal(calls.length, 2);
});

test("the same, already-expired key back defers the next renewal a day out", async () => {
  const { oauth } = fakeAssemblyAI((call) =>
    call.path === "/v1/oauth2/token"
      ? [200, { access_token: "at" }]
      : [200, { api_key: "k", api_key_expires_at: iso(T0 - 1) }],
  );
  const table = memoryTable({
    u_a: { client_id: "u_a", api_key: "k", api_key_expires_at: iso(T0 - 1), refresh_token: "rt" },
  });
  const keys = createKeyStore({ oauth, table, now: () => T0 });
  assert.equal(await keys.keyFor("u_a"), "k");
  assert.equal(table.data.get("u_a").api_key_rotates_at, iso(T0 + DAY));
});

test("an unreachable server keeps the key in hand until it expires, retried after a pause", async () => {
  // A 400 that is not a dead grant (a proxy page mid-deploy) decides nothing.
  const { oauth, calls } = fakeAssemblyAI(() => [400, { error: "invalid_request" }]);
  const row = {
    client_id: "u_a",
    api_key: "k",
    api_key_rotates_at: iso(T0 - 1),
    api_key_expires_at: iso(T0 + DAY),
    refresh_token: "rt",
  };
  let now = T0;
  const keys = createKeyStore({
    oauth,
    table: memoryTable({ u_a: row }),
    now: () => now,
    log: quiet,
  });
  assert.equal(await keys.keyFor("u_a"), "k");
  await keys.idle();
  assert.equal(calls.length, 1);
  // Backing off: the next sessions do not each ask AssemblyAI again.
  now = T0 + 2 * 60 * 1000;
  assert.equal(await keys.keyFor("u_a"), "k");
  assert.equal(calls.length, 1);
  now = T0 + 2 * DAY;
  assert.equal(await keys.keyFor("u_a"), undefined);
  assert.equal(calls.length, 2);
});

test("disconnect revokes the grant with a fresh access token, then forgets the key", async () => {
  const { oauth, calls } = fakeAssemblyAI((call) =>
    call.path === "/v1/oauth2/token" ? [200, { access_token: "at-9" }] : [200, {}],
  );
  const table = memoryTable({ u_a: { client_id: "u_a", api_key: "k", refresh_token: "rt" } });
  const keys = createKeyStore({ oauth, table, now: () => T0 });
  await keys.disconnect("u_a");
  assert.deepEqual(
    calls.map((c) => [c.path, c.auth]),
    [
      ["/v1/oauth2/token", undefined],
      ["/api/v2/oauth/api-key/revoke", "Bearer at-9"],
    ],
  );
  assert.equal(table.data.has("u_a"), false);
});

test("sign-out waits out a renewal in flight and revokes with the token it rotated to", async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const { oauth, calls } = fakeAssemblyAI((call) => {
    if (call.path === "/v1/oauth2/token") {
      return call.form.refresh_token === "rt-1"
        ? [200, { access_token: "at-2", refresh_token: "rt-2" }]
        : [200, { access_token: "at-3" }];
    }
    if (call.path === "/api/v2/oauth/api-key") return [200, { api_key: "key-2" }];
    return [200, {}];
  });
  const table = memoryTable({
    u_a: {
      client_id: "u_a",
      api_key: "key-1",
      api_key_expires_at: iso(T0 + DAY),
      api_key_rotates_at: iso(T0 - 1),
      refresh_token: "rt-1",
    },
  });
  // The renewal's first write waits until sign-out has begun.
  const put = table.put;
  table.put = async (row) => {
    await gate;
    return put(row);
  };
  const keys = createKeyStore({ oauth, table, now: () => T0 });
  assert.equal(await keys.keyFor("u_a"), "key-1");
  const out = keys.disconnect("u_a");
  release();
  await out;
  // Revoked with the refresh token the renewal rotated to, and nothing written back.
  const refreshes = calls.filter((c) => c.path === "/v1/oauth2/token");
  assert.deepEqual(
    refreshes.map((c) => c.form.refresh_token),
    ["rt-1", "rt-2"],
  );
  assert.equal(calls.at(-1).auth, "Bearer at-3");
  assert.equal(table.data.has("u_a"), false);
  assert.equal(await keys.keyFor("u_a"), undefined);
});

test("a revoke the server could not confirm keeps the key, so a retry can still end it", async () => {
  const { oauth } = fakeAssemblyAI((call) =>
    call.path === "/v1/oauth2/token"
      ? [200, { access_token: "at", refresh_token: "rt-new" }]
      : [503, {}],
  );
  const table = memoryTable({ u_a: { client_id: "u_a", api_key: "k", refresh_token: "rt" } });
  const keys = createKeyStore({ oauth, table, now: () => T0 });
  await assert.rejects(keys.disconnect("u_a"), /revoke failed: 503/);
  assert.equal(table.data.has("u_a"), true);
  // The rotated token is the one kept: the old one can no longer end the grant.
  assert.equal(table.data.get("u_a").refresh_token, "rt-new");
});
