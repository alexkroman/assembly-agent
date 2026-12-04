import { afterEach, expect, test, vi } from "vitest";
import { installFakeSupabase, SUPABASE_ENV } from "../../test/helpers/supabase.ts";
import { apps } from "./apps.ts";
import { watch, watchFor } from "./watches.ts";

// Starting a watch (watches.ts `watch`): the trigger is made on the speaker's OWN account,
// the row saved is theirs, and asking again for the same trigger replaces what it listens
// for rather than adding a second. And an event with no trigger id is no watch's.

const ctx = { env: { ...SUPABASE_ENV, COMPOSIO_API_KEY: "ak_test" } };

afterEach(() => {
  vi.restoreAllMocks();
});

const asked = (instruction: string) => ({
  app: "gmail",
  trigger: "GMAIL_NEW_GMAIL_MESSAGE",
  config: { labelIds: "INBOX" },
  instruction,
});

test("a watch is a trigger on the speaker's own account and a row of theirs", async () => {
  const db = installFakeSupabase();
  const upsert = vi.spyOn(apps, "upsertTrigger").mockResolvedValue("ti_1");
  const saved = await watch(ctx, "u_me", asked("an email from Sam"));
  expect(upsert).toHaveBeenCalledWith(ctx, "u_me", "GMAIL_NEW_GMAIL_MESSAGE", {
    labelIds: "INBOX",
  });
  expect(saved).toMatchObject({
    trigger_id: "ti_1",
    client_id: "u_me",
    app: "gmail",
    trigger_slug: "GMAIL_NEW_GMAIL_MESSAGE",
    instruction: "an email from Sam",
  });
  expect(db.tables.app_watches).toHaveLength(1);
  expect(db.requests()).toContainEqual(
    expect.stringMatching(/^POST \/app_watches\?on_conflict=trigger_id/),
  );
});

test("the same trigger asked for again replaces what it listens for", async () => {
  const db = installFakeSupabase();
  vi.spyOn(apps, "upsertTrigger").mockResolvedValue("ti_1");
  await watch(ctx, "u_me", asked("an email from Sam"));
  await watch(ctx, "u_me", asked("an email from Sam or Kim"));
  expect(db.tables.app_watches?.map((w) => w.instruction)).toEqual(["an email from Sam or Kim"]);
});

test("when the database answers no row, the watch is still answered, stamped now", async () => {
  installFakeSupabase({}, [
    (req) =>
      req.host === "supabase.test" && req.method === "POST" ? { status: 201, body: [] } : undefined,
  ]);
  vi.spyOn(apps, "upsertTrigger").mockResolvedValue("ti_1");
  const before = Date.now();
  const saved = await watch(ctx, "u_me", asked("an email from Sam"));
  expect(saved).toMatchObject({ trigger_id: "ti_1", client_id: "u_me" });
  expect(Date.parse(saved.created_at)).toBeGreaterThanOrEqual(before - 1000);
});

test("an event naming no trigger is no watch's, and nothing is looked up", async () => {
  const db = installFakeSupabase();
  expect(await watchFor(ctx, { id: "evt_1", type: "composio.trigger.message" })).toBeUndefined();
  expect(
    await watchFor(ctx, { id: "evt_2", type: "composio.trigger.message", metadata: {} }),
  ).toBeUndefined();
  expect(db.requests()).toEqual([]);
});
