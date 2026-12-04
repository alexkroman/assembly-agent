import { createHmac } from "node:crypto";
import { createRecordingWorkflows, createRouteContext } from "@alexkroman1/aai/testing";
import { isRecord } from "@alexkroman1/aai/utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import { callRoute, refusal, request, routeAt } from "../../test/helpers/routes.ts";
import { installFakeSupabase, SUPABASE_ENV } from "../../test/helpers/supabase.ts";
import { appEvent } from "../shared.ts";
import { MIN_APP_SEARCH } from "./app-search.ts";
import { apps } from "./apps.ts";
import { MAX_EVENT_CHARS } from "./watches.ts";

// The Apps page's routes and Composio's webhook. Composio itself is the SDK's composio()
// (tested there and in apps.test.ts), so it is spied on here: what these pin is that
// every call is made for the signed-in user and no one else, that a malformed app name or
// return address never reaches Composio, that a watch is listed and stopped only by its
// owner, and that a webhook event starts a run only when it is signed AND its trigger is a
// watch of the very user it claims to be for.

const SECRET = "composio-webhook-secret";
const env = { ...SUPABASE_ENV, COMPOSIO_API_KEY: "ak_test", COMPOSIO_WEBHOOK_SECRET: SECRET };
const ctx = createRouteContext({ env });

afterEach(() => {
  vi.restoreAllMocks();
});

const gmail = {
  slug: "gmail",
  name: "Gmail",
  logo: "",
  description: "Email by Google",
  connected: true,
};

describe("GET /apps", () => {
  test("with no search, the user's own connected apps", async () => {
    const list = vi.spyOn(apps, "listApps").mockResolvedValue([gmail]);
    expect(await callRoute("GET /apps", { clientId: "u_me" }, ctx)).toEqual({ apps: [gmail] });
    expect(list).toHaveBeenCalledWith(ctx, "u_me", { connectedOnly: true });
  });

  test("a search reaches the catalog, trimmed and capped", async () => {
    const list = vi.spyOn(apps, "listApps").mockResolvedValue([gmail]);
    const search = ` ${"g".repeat(150)} `;
    await callRoute("GET /apps", { clientId: "u_me", query: { search } }, ctx);
    expect(list).toHaveBeenCalledWith(ctx, "u_me", { search: "g".repeat(100) });
  });

  test("a search too short for Composio matches nothing, without asking it", async () => {
    const list = vi.spyOn(apps, "listApps").mockResolvedValue([gmail]);
    const search = "g".repeat(MIN_APP_SEARCH - 1);
    expect(await callRoute("GET /apps", { clientId: "u_me", query: { search } }, ctx)).toEqual({
      apps: [],
    });
    expect(list).not.toHaveBeenCalled();
  });
});

describe("POST /apps/:app/connect", () => {
  const connect = (app: string, body: unknown) =>
    callRoute("POST /apps/:app/connect", { clientId: "u_me", params: { app }, body }, ctx);

  test("answers the Connect Link for the user's own account, back to the page", async () => {
    const link = vi.spyOn(apps, "connectLink").mockResolvedValue("https://connect.test/l_1");
    const out = await connect("gmail", { returnTo: " https://page.test/apps " });
    expect(out).toEqual({ url: "https://connect.test/l_1" });
    expect(link).toHaveBeenCalledWith(ctx, "u_me", "gmail", "https://page.test/apps");
  });

  test("an app name that isn't one, or a return address that isn't the page's, is a 400", async () => {
    const link = vi.spyOn(apps, "connectLink").mockResolvedValue("https://connect.test/l_1");
    expect(await refusal(connect("../admin", { returnTo: "https://page.test" }))).toEqual({
      status: 400,
      error: "not an app name",
    });
    expect((await refusal(connect("gmail", { returnTo: "javascript:alert(1)" }))).status).toBe(400);
    expect(link).not.toHaveBeenCalled();
  });
});

describe("DELETE /apps/:app", () => {
  test("disconnects the app from the user's own account", async () => {
    const off = vi.spyOn(apps, "disconnect").mockResolvedValue(true);
    const out = await callRoute(
      "DELETE /apps/:app",
      { clientId: "u_me", params: { app: "gmail" } },
      ctx,
    );
    expect(out).toEqual({ disconnected: true });
    expect(off).toHaveBeenCalledWith(ctx, "u_me", "gmail");
  });

  test("an app name that isn't one never reaches Composio", async () => {
    const off = vi.spyOn(apps, "disconnect").mockResolvedValue(true);
    const out = callRoute(
      "DELETE /apps/:app",
      { clientId: "u_me", params: { app: "Gmail!" } },
      ctx,
    );
    expect((await refusal(out)).status).toBe(400);
    const unnamed = callRoute("DELETE /apps/:app", { clientId: "u_me" }, ctx);
    expect(await refusal(unnamed)).toEqual({ status: 400, error: "not an app name" });
    expect(off).not.toHaveBeenCalled();
  });
});

const watchRow = (trigger_id: string, client_id: string, instruction: string) => ({
  trigger_id,
  client_id,
  app: "gmail",
  trigger_slug: "GMAIL_NEW_GMAIL_MESSAGE",
  instruction,
  created_at: `2026-11-2${trigger_id.slice(-1)}T00:00:00Z`,
});
const seed = () => ({
  app_watches: [
    watchRow("ti_1", "u_me", "an email from Sam"),
    watchRow("ti_2", "u_other", "an email from the bank"),
  ],
});

describe("GET /watches", () => {
  test("lists the user's own watches only", async () => {
    installFakeSupabase(seed());
    expect(await callRoute("GET /watches", { clientId: "u_me" }, ctx)).toEqual({
      watches: [
        {
          id: "ti_1",
          app: "gmail",
          instruction: "an email from Sam",
          createdAt: "2026-11-21T00:00:00Z",
        },
      ],
    });
  });
});

describe("DELETE /watches/:id", () => {
  const stop = (clientId: string, id?: string) =>
    callRoute("DELETE /watches/:id", { clientId, params: id ? { id } : {} }, ctx);

  test("stops the user's own watch: its trigger, then its row", async () => {
    const db = installFakeSupabase(seed());
    const gone = vi.spyOn(apps, "deleteTrigger").mockResolvedValue(true);
    expect(await stop("u_me", "ti_1")).toEqual({ stopped: true });
    expect(gone).toHaveBeenCalledWith(ctx, "ti_1");
    expect(db.tables.app_watches?.map((w) => w.trigger_id)).toEqual(["ti_2"]);
  });

  test("another user's watch, or none named, is not stopped", async () => {
    const db = installFakeSupabase(seed());
    const gone = vi.spyOn(apps, "deleteTrigger").mockResolvedValue(true);
    expect(await stop("u_me", "ti_2")).toEqual({ stopped: false });
    expect(await stop("u_me")).toEqual({ stopped: false });
    expect(gone).not.toHaveBeenCalled();
    expect(db.tables.app_watches).toHaveLength(2);
  });
});

describe("POST /composio/webhook", () => {
  const KEY = "POST /composio/webhook";

  /** A delivery as Composio sends it, signed with `secret` (Standard Webhooks). */
  function delivery(event: Record<string, unknown>, secret = SECRET) {
    const rawBody = JSON.stringify(event);
    const id = "msg_1";
    const timestamp = String(Math.floor(Date.now() / 1000));
    const mac = createHmac("sha256", secret).update(`${id}.${timestamp}.${rawBody}`).digest();
    const headers = {
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${mac.toString("base64")}`,
    };
    return request(KEY, { body: event, rawBody, headers });
  }

  const triggerEvent = (trigger_id: string, user_id: string) => ({
    id: "evt_1",
    type: "composio.trigger.message",
    metadata: { trigger_id, user_id },
    data: { from: "sam@example.com", subject: "Dinner?", body: "z".repeat(10_000) },
  });

  const hook = () => {
    const workflows = createRecordingWorkflows();
    return { workflows, ctx: createRouteContext({ env, workflows }) };
  };

  test("an event for a user's own watch starts one appEvent run for that user", async () => {
    installFakeSupabase(seed());
    const { workflows, ctx } = hook();
    const out = await routeAt(KEY)(delivery(triggerEvent("ti_1", "u_me")), ctx);
    expect(out).toEqual({ started: true });
    expect(workflows.starts).toHaveLength(1);
    const [start] = workflows.starts;
    expect(start?.def).toBe(appEvent);
    expect(start?.input).toMatchObject({
      clientId: "u_me",
      instruction: "an email from Sam",
      app: "gmail",
      trigger: "GMAIL_NEW_GMAIL_MESSAGE",
    });
    const input: unknown = start?.input;
    const text = isRecord(input) && typeof input.event === "string" ? input.event : "";
    expect(text).toContain("Dinner?");
    expect(text.length).toBeLessThanOrEqual(MAX_EVENT_CHARS);
    // A redelivery is the same run: the event id is its dedupe key.
    expect(start?.options).toMatchObject({
      key: "u_me",
      dedupeKey: "evt_1",
      label: "an email from Sam",
      // Whose AssemblyAI key the run spends: the watch's owner, as no one is signed in.
      client: "u_me",
    });
  });

  test("an event claiming a watch for a user who doesn't own it starts nothing", async () => {
    installFakeSupabase(seed());
    const { workflows, ctx } = hook();
    const out = await routeAt(KEY)(delivery(triggerEvent("ti_2", "u_me")), ctx);
    expect(out).toEqual({ ignored: "no such watch" });
    expect(await routeAt(KEY)(delivery(triggerEvent("ti_9", "u_me")), ctx)).toEqual({
      ignored: "no such watch",
    });
    expect(workflows.starts).toEqual([]);
  });

  test("an unsigned or wrongly signed delivery is refused before any lookup", async () => {
    const db = installFakeSupabase(seed());
    const { workflows, ctx } = hook();
    const forged = delivery(triggerEvent("ti_1", "u_me"), "not-the-secret");
    expect((await refusal(routeAt(KEY)(forged, ctx))).status).toBe(401);
    const bare = request(KEY, { body: triggerEvent("ti_1", "u_me"), rawBody: "{}" });
    expect((await refusal(routeAt(KEY)(bare, ctx))).status).toBe(401);
    expect(db.requests()).toEqual([]);
    expect(workflows.starts).toEqual([]);
  });

  test("a project event that isn't a trigger's is acknowledged and ignored", async () => {
    const db = installFakeSupabase(seed());
    const { workflows, ctx } = hook();
    const expired = { id: "evt_2", type: "composio.connected_account.expired", metadata: {} };
    expect(await routeAt(KEY)(delivery(expired), ctx)).toEqual({
      ignored: "composio.connected_account.expired",
    });
    expect(db.requests()).toEqual([]);
    expect(workflows.starts).toEqual([]);
  });
});
