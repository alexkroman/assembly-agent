// Each signed-in user's own AssemblyAI API key: what their voice sessions and background
// runs are billed to, so nobody spends the operator's key. The same connection the
// Blurt app makes (~/Code/blurt, ARCHITECTURE.md "Sign in with AssemblyAI"):
//
//   1. Sign-in asks for `aai:api` (what the key exchange checks for) and
//      `offline_access` (a refresh token). Supabase runs that OAuth flow and hands the
//      server AssemblyAI's own tokens (`provider_token`, `provider_refresh_token`).
//   2. `connect` trades the access token for the connection's API key
//      (POST <origin>/api/v2/oauth/api-key) and stores key + refresh token, server-side
//      only (supabase/migrations/…_assemblyai_connections.sql).
//   3. `keyFor` answers the stored key, renewing it when it is due: from
//      `api_key_rotates_at` (the server mints the next key once an exchange lands inside
//      that window), else two days before `api_key_expires_at`. A renewal refreshes the
//      access token (keeping a rotated refresh token before anything else can fail) and
//      exchanges again. It runs in the BACKGROUND while the key in hand is still valid —
//      a session never waits on AssemblyAI for a key it already has — and only an
//      expired key waits for it.
//   4. `disconnect` (sign-out) revokes the grant, which disables the key, and forgets it.
//
// A refused refresh or exchange means the connection was ended elsewhere: the row is
// dropped and the user signs in again — unless another worker has meanwhile renewed it
// with a newer refresh token, which only a conditional delete can tell. An unreachable
// server changes nothing: the key in hand keeps being used until it expires, and the
// renewal is retried after RETRY_MS, not on every session.
//
// More than one server process may share the table, so a renewal reads the row fresh,
// and every write it makes holds only while the row still has the refresh token the
// renewal started from.

import { serviceDb } from "./service-db.mjs";

const TOKEN_URL = "https://auth.assemblyai.com/v1/oauth2/token";
const API_ORIGIN = "https://www.assemblyai.com";
/** Renew this long before expiry when the exchange gave no rotation time. */
const RENEW_BEFORE_EXPIRY_MS = 2 * 24 * 60 * 60 * 1000;
/** How long a row read from the table (or its absence) is trusted before it is read again. */
const CACHE_MS = 60 * 1000;
/** How long after a renewal AssemblyAI could not answer before it is tried again. */
const RETRY_MS = 5 * 60 * 1000;
/** How far out the next renewal goes when a renewal answers a key that is already expired. */
const DUE_DEFER_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 15 * 1000;
const TABLE = "assemblyai_connections";

/** What a refused or failed AssemblyAI call means for the connection. */
export class ConnectionError extends Error {
  /**
   * @param {"rejected" | "forbidden" | "unreachable"} kind `rejected`: the grant is dead,
   *   sign in again. `forbidden`: this member may not have a key (a role without API
   *   access). `unreachable`: nothing was decided; try later.
   */
  constructor(kind, message) {
    super(message);
    this.name = "ConnectionError";
    this.kind = kind;
  }
}

/** RFC 6749 §5.2: only these errors say the credential itself is dead. */
const DEAD_GRANT = new Set(["invalid_grant", "invalid_client"]);

/** The parsed JSON body, or undefined (a proxy's HTML page, an empty body). */
async function jsonOf(res) {
  try {
    return await res.json();
  } catch {}
}

/** The refusal's own words (`error`, `error_description`, `detail`), never a credential. */
function reasonOf(body) {
  const words = [body?.error, body?.error_description, body?.detail].filter(
    (w) => typeof w === "string" && w.trim(),
  );
  return words.length > 0 ? `: ${words.join(" — ")}` : "";
}

/**
 * What kind of token was refused, for the log: a JWT's routing claims (issuer, audience,
 * scopes, client, expiry), or "opaque" and its length. Never the token or its signature.
 */
export function tokenShape(token) {
  const parts = typeof token === "string" ? token.split(".") : [];
  if (parts.length !== 3) return `opaque, ${String(token ?? "").length} chars`;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const keep = ["iss", "aud", "scope", "scp", "client_id", "azp", "exp"];
    const shown = Object.fromEntries(keep.filter((k) => k in claims).map((k) => [k, claims[k]]));
    if (typeof shown.exp === "number") shown.exp = new Date(shown.exp * 1000).toISOString();
    return `JWT ${JSON.stringify(shown)}`;
  } catch {
    return `opaque, ${token.length} chars`;
  }
}

/** An ISO date string, or null for anything unparsable. */
function dateOrNull(value) {
  if (typeof value !== "string") return null;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

/** When a stored connection's key should be renewed, in epoch ms (Infinity: never). */
export function renewalDue(row) {
  if (row.api_key_rotates_at) return Date.parse(row.api_key_rotates_at);
  if (row.api_key_expires_at) return Date.parse(row.api_key_expires_at) - RENEW_BEFORE_EXPIRY_MS;
  return Number.POSITIVE_INFINITY;
}

/**
 * The wire half: AssemblyAI's token endpoint and its two key routes. Every call is a
 * POST with a deadline; a non-2xx is a `ConnectionError` and never carries a credential.
 */
export function createAssemblyAIOAuth({
  clientId,
  clientSecret,
  tokenUrl = TOKEN_URL,
  apiOrigin = API_ORIGIN,
  fetch = globalThis.fetch,
}) {
  const origin = apiOrigin.replace(/\/+$/, "");
  const post = (url, init) =>
    fetch(url, {
      method: "POST",
      ...init,
      headers: { accept: "application/json", ...init.headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch((err) => {
      throw new ConnectionError("unreachable", `${new URL(url).pathname}: ${err.message}`);
    });

  return {
    /** A fresh access token (and maybe a rotated refresh token) from a refresh token. */
    async refresh(refreshToken) {
      const res = await post(tokenUrl, {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: clientId,
          client_secret: clientSecret,
        }).toString(),
      });
      const body = await jsonOf(res);
      if (res.ok && typeof body?.access_token === "string" && body.access_token) {
        return {
          accessToken: body.access_token,
          refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : undefined,
        };
      }
      // Any other 400 (an `invalid_request` mid-deploy, a proxy's page) says nothing
      // about the grant, and reading it as a refusal would sign the user out.
      if ((res.status === 400 || res.status === 401) && DEAD_GRANT.has(body?.error)) {
        throw new ConnectionError("rejected", `token refresh refused: ${body.error}`);
      }
      throw new ConnectionError("unreachable", `token refresh failed: ${res.status}`);
    },

    /** The connection's API key for this access token. */
    async exchange(accessToken) {
      const res = await post(`${origin}/api/v2/oauth/api-key`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      const body = await jsonOf(res);
      if (res.ok && typeof body?.api_key === "string" && body.api_key.trim()) {
        return {
          apiKey: body.api_key.trim(),
          expiresAt: dateOrNull(body.api_key_expires_at),
          rotatesAt: dateOrNull(body.api_key_rotates_at),
        };
      }
      if (res.status === 401) {
        throw new ConnectionError(
          "rejected",
          `key exchange refused: 401${reasonOf(body)} (token: ${tokenShape(accessToken)})`,
        );
      }
      if (res.status === 403) {
        const why = body?.error_description ?? body?.detail;
        throw new ConnectionError(
          "forbidden",
          `key exchange forbidden${typeof why === "string" ? `: ${why}` : ""}`,
        );
      }
      throw new ConnectionError("unreachable", `key exchange failed: ${res.status}`);
    },

    /** Ends the connection: revokes the grant and disables its key. */
    async revoke(accessToken) {
      const res = await post(`${origin}/api/v2/oauth/api-key/revoke`, {
        headers: { authorization: `Bearer ${accessToken}` },
      });
      if (res.ok) return;
      if (res.status === 401) throw new ConnectionError("rejected", "revoke refused: 401");
      // 503 is the server saying the revoke failed: the grant is still live.
      throw new ConnectionError("unreachable", `revoke failed: ${res.status}`);
    },
  };
}

/** The `assemblyai_connections` table over PostgREST, as the agent's service role. */
export function createConnectionTable({ supabaseUrl, secretKey }) {
  const db = serviceDb({ supabaseUrl, secretKey });
  const fail = (what, { error, status }) => {
    throw new Error(`${TABLE} ${what}: ${status} ${error.message}`);
  };
  // Narrows a query to the row while it holds `refreshToken` (a string, or null for
  // none); undefined leaves it unconditional.
  const holding = (query, refreshToken) => {
    if (refreshToken === null) return query.is("refresh_token", null);
    if (refreshToken !== undefined) return query.eq("refresh_token", refreshToken);
    return query;
  };
  return {
    async get(tenant) {
      const res = await db
        .from("assemblyai_connections")
        .select("*")
        .eq("client_id", tenant)
        .maybeSingle();
      if (res.error) fail("read", res);
      return res.data ?? undefined;
    },
    async put(row) {
      const res = await db
        .from("assemblyai_connections")
        .upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: "client_id" });
      if (res.error) fail("write", res);
    },
    /**
     * Updates `tenant`'s row only while it still holds `refreshToken`, so a renewal never
     * writes back a row that sign-out deleted, or over one another worker renewed.
     * Resolves whether a row was updated.
     */
    async update(tenant, fields, { refreshToken }) {
      const query = db
        .from("assemblyai_connections")
        .update({ ...fields, updated_at: new Date().toISOString() })
        .eq("client_id", tenant);
      const res = await holding(query, refreshToken).select("client_id");
      if (res.error) fail("write", res);
      return (res.data?.length ?? 0) > 0;
    },
    /**
     * Deletes `tenant`'s row. With `refreshToken`, only while the row still holds that
     * token, so a refusal of a stale token never drops the row another worker just renewed.
     */
    async delete(tenant, { refreshToken } = {}) {
      const query = db.from("assemblyai_connections").delete().eq("client_id", tenant);
      const res = await holding(query, refreshToken);
      if (res.error) fail("delete", res);
    },
  };
}

/** When `row`'s key stops working: its expiry, or never when none was given. */
function expiryOf(row) {
  return row.api_key_expires_at ? Date.parse(row.api_key_expires_at) : Number.POSITIVE_INFINITY;
}

/**
 * Per-user keys over a table and the wire. `keyFor` is what the server's credentials
 * hook calls for every session and every workflow walk, so a row — or its absence — is
 * cached briefly, and both the read and a renewal are single-flight per user, the
 * renewal off the caller's path.
 */
export function createKeyStore({ oauth, table, now = Date.now, log = console }) {
  /** tenant → { row, at }: the row (undefined for none) as read within CACHE_MS. */
  const cache = new Map();
  /** tenant → the table read in flight. */
  const reading = new Map();
  /** tenant → the renewal in flight. */
  const renewing = new Map();
  /** tenant → when a renewal AssemblyAI could not answer may be tried again. */
  const retryAt = new Map();
  /** Tenants signing out: no renewal may start meanwhile. */
  const disconnecting = new Set();
  /**
   * tenant → a refresh token AssemblyAI rotated to that the table failed to keep. The
   * stored one no longer works, so this is the one the next renewal (or sign-out) uses.
   */
  const rotated = new Map();

  const remember = (tenant, row) => cache.set(tenant, { row, at: now() });

  function read(tenant) {
    const hit = cache.get(tenant);
    if (hit && now() - hit.at < CACHE_MS) return hit.row;
    let pending = reading.get(tenant);
    if (!pending) {
      pending = table
        .get(tenant)
        .then((row) => {
          remember(tenant, row);
          return row;
        })
        .finally(() => reading.delete(tenant));
      reading.set(tenant, pending);
    }
    return pending;
  }

  /** The row changed or went away under us: drop what we hold, and read it afresh. */
  function moved(tenant) {
    rotated.delete(tenant);
    cache.delete(tenant);
  }

  /** A row for `key`, keeping the refresh token we hold when the call returned none. */
  function rowOf(tenant, key, refreshToken) {
    return {
      client_id: tenant,
      api_key: key.apiKey,
      api_key_expires_at: key.expiresAt,
      api_key_rotates_at: key.rotatesAt,
      refresh_token: refreshToken ?? null,
    };
  }

  /**
   * A fresh access token for `row`'s grant. A rotated refresh token is the only one that
   * works from then on, so it is kept before anything else can fail: in memory first, so
   * a failed write cannot lose it, then in the table while the row still holds `held`.
   * Resolves the tokens, and whether the table took the rotated one (false: the row
   * changed or went away meanwhile).
   */
  async function refreshFor(tenant, row, held) {
    const current = rotated.get(tenant) ?? row.refresh_token;
    if (!current) throw new ConnectionError("rejected", "no refresh token to renew with");
    const tokens = await oauth.refresh(current);
    const refreshToken = tokens.refreshToken ?? current;
    if (refreshToken === row.refresh_token) {
      return { accessToken: tokens.accessToken, refreshToken, kept: true };
    }
    rotated.set(tenant, refreshToken);
    const kept = await table.update(tenant, { refresh_token: refreshToken }, held);
    rotated.delete(tenant);
    if (kept) {
      held.refreshToken = refreshToken;
      remember(tenant, { ...row, refresh_token: refreshToken });
    }
    return { accessToken: tokens.accessToken, refreshToken, kept };
  }

  /**
   * `tenant`'s renewal: the one in flight, a new one, or undefined while backing off
   * after AssemblyAI could not answer. Never rejects: it resolves the renewed row, or
   * undefined when there is none (the connection ended, or nothing was decided).
   */
  function renewOnce(tenant) {
    const inFlight = renewing.get(tenant);
    if (inFlight) return inFlight;
    if (disconnecting.has(tenant) || (retryAt.get(tenant) ?? 0) > now()) return;
    const pending = settle(tenant).finally(() => renewing.delete(tenant));
    renewing.set(tenant, pending);
    return pending;
  }

  /** `renew`, with its failure decided here: the renewed row, or undefined. */
  async function settle(tenant) {
    // The refresh token the table holds for this renewal; every write is conditional on it.
    const held = { refreshToken: undefined };
    try {
      const next = await renew(tenant, held);
      retryAt.delete(tenant);
      return next;
    } catch (err) {
      if (err instanceof ConnectionError && err.kind === "rejected") {
        log.warn?.(`AssemblyAI connection for ${tenant} ended: ${err.message}`);
        // Another worker may have renewed the row with a newer token meanwhile: drop it
        // only if it still holds the one refused.
        moved(tenant);
        retryAt.delete(tenant);
        try {
          await table.delete(tenant, held);
        } catch (e) {
          log.error?.(`dropping the AssemblyAI connection for ${tenant} failed`, e);
        }
        return;
      }
      // Unreachable: the key in hand is still good until it expires.
      log.warn?.(`AssemblyAI key renewal for ${tenant} deferred: ${err.message}`);
      retryAt.set(tenant, now() + RETRY_MS);
    }
  }

  async function renew(tenant, held) {
    // The row as it stands, not as cached: another worker may have renewed it (its
    // refresh token is then the only one that works) or signed the user out.
    const row = await table.get(tenant);
    if (!row) return moved(tenant);
    held.refreshToken = row.refresh_token ?? null;
    if (renewalDue(row) > now()) {
      remember(tenant, row);
      return row;
    }
    const tokens = await refreshFor(tenant, row, held);
    if (!tokens.kept) return moved(tenant);
    const key = await oauth.exchange(tokens.accessToken);
    const next = rowOf(tenant, key, tokens.refreshToken);
    // A key that comes back already due (the same key from a server that did not rotate
    // early, or one that lives under two days): defer the next renewal to its expiry, or
    // a day out once it has expired, instead of renewing again on every session. It is
    // stored, so every worker defers alike.
    if (renewalDue(next) <= now()) {
      const expiry = expiryOf(next);
      const deferTo = Number.isFinite(expiry) && expiry > now() ? expiry : now() + DUE_DEFER_MS;
      next.api_key_rotates_at = new Date(deferTo).toISOString();
    }
    if (!(await table.update(tenant, next, held))) return moved(tenant);
    remember(tenant, next);
    return next;
  }

  return {
    /**
     * After sign-in: trade AssemblyAI's access token for the user's key and keep it.
     * Throws a `ConnectionError` when no key could be had (the caller logs it; the
     * user's sessions are then refused until they sign in again).
     */
    async connect(tenant, { accessToken, refreshToken }) {
      const key = await oauth.exchange(accessToken);
      // A sign-in that brought no refresh token keeps the one stored, not a null that
      // would end the connection at its next renewal.
      const kept = refreshToken ?? (await table.get(tenant))?.refresh_token;
      rotated.delete(tenant);
      const row = rowOf(tenant, key, kept);
      await table.put(row);
      remember(tenant, row);
    },

    /**
     * The user's API key; undefined when they have none that works. A due renewal runs
     * in the background while the key in hand is still valid, and is waited for only
     * once it has expired.
     */
    async keyFor(tenant) {
      const row = await read(tenant);
      if (!row) return;
      if (renewalDue(row) > now()) return row.api_key;
      const pending = renewOnce(tenant);
      if (expiryOf(row) > now()) return row.api_key;
      return (await pending)?.api_key;
    },

    /** Resolves once no renewal is in flight (for tests, and a graceful shutdown). */
    async idle() {
      await Promise.all(renewing.values());
    },

    /**
     * Sign-out: revoke the grant (disabling the key), then forget it. A connection the
     * server already ended is forgotten too; one it could not confirm ending is kept,
     * and the error rethrown, so a retry can still revoke it.
     */
    async disconnect(tenant) {
      // No renewal may race the revoke: none starts from here on, the one in flight
      // finishes first, and the row is read fresh — its refresh token may be newer
      // than any cached copy.
      disconnecting.add(tenant);
      try {
        await renewing.get(tenant);
        const row = await table.get(tenant);
        remember(tenant, row);
        if (!row) return;
        try {
          const tokens = await refreshFor(tenant, row, { refreshToken: row.refresh_token ?? null });
          await oauth.revoke(tokens.accessToken);
        } catch (err) {
          // A grant the server already ended is done; anything undecided is rethrown.
          if (!(err instanceof ConnectionError && err.kind === "rejected")) throw err;
        }
        remember(tenant, undefined);
        rotated.delete(tenant);
        await table.delete(tenant);
      } finally {
        disconnecting.delete(tenant);
      }
    },
  };
}
