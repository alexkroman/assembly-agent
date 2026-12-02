import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { expect, test } from "vitest";
import textMe, { MAX_TEXTS_PER_DAY } from "./tools/text_me.ts";

// The multi-tenant text_me: only the signed-in user's own verified number, capped per day.

const env = {
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_SECRET_KEY: "sb_secret_test",
  TEXTBELT_KEY: "tb-test",
};
const PHONE = "+15035550100";
const asUser = (clientId: string | undefined = "u_sam") => createToolContext({ env, clientId });

function backend(rows: { key: string; value: string }[]) {
  return installStubFetchRoutes({
    "GET supabase.test": (req) => ({
      body: req.searchParams.get("client_id") === "eq.u_sam" ? rows : [],
    }),
    "POST supabase.test": { status: 201 },
    "DELETE supabase.test": { status: 204 },
    "https://textbelt.com/text": { body: { success: true, textId: "t1" } },
  });
}

test("texts the signed-in user's own verified number, and counts it", async () => {
  const net = backend([{ key: "phone", value: PHONE }]);
  const out = await runTool(textMe, { message: "123 Main St" }, asUser());
  expect(out).toEqual({ sent: true, to: expect.stringContaining("0 1 0 0") });
  const [sent] = net.to("https://textbelt.com/text");
  expect(JSON.stringify(sent?.body)).toContain(PHONE);
  const today = new Date().toISOString().slice(0, 10);
  expect(JSON.stringify(net.to("POST supabase.test"))).toContain(`${today}:1`);
});

test("with no verified number it asks for one, and texts no one", async () => {
  const net = backend([]);
  const out = await runTool(textMe, { message: "hi" }, asUser());
  expect(out).toMatchObject({ error: expect.stringMatching(/phone/i) });
  expect(net.to("https://textbelt.com/text")).toEqual([]);
});

test("another user's number is never used", async () => {
  const net = backend([{ key: "phone", value: PHONE }]);
  const out = await runTool(textMe, { message: "hi" }, asUser("u_other"));
  expect(out).toMatchObject({ error: expect.any(String) });
  expect(net.to("https://textbelt.com/text")).toEqual([]);
});

test("stops at the daily limit", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const net = backend([
    { key: "phone", value: PHONE },
    { key: "texts_today", value: `${today}:${MAX_TEXTS_PER_DAY}` },
  ]);
  const out = await runTool(textMe, { message: "hi" }, asUser());
  expect(out).toMatchObject({ error: expect.stringMatching(/limit/) });
  expect(net.to("https://textbelt.com/text")).toEqual([]);
});

test("refuses a session with no user", async () => {
  backend([{ key: "phone", value: PHONE }]);
  const out = await runTool(textMe, { message: "hi" }, createToolContext({ env }));
  expect(out).toMatchObject({ error: expect.any(String) });
});
