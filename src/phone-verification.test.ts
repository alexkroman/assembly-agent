import { hashCode } from "@alexkroman1/aai";
import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { expect, test } from "vitest";
import {
  type FakeSupabase,
  installFakeSupabase,
  profileOf,
  profileRows,
  SUPABASE_ENV,
} from "../test/helpers/supabase.ts";
import confirmPhone from "../tools/confirm_phone.ts";
import updateProfile from "../tools/update_profile.ts";
import { CODE_TTL_MS, describeProfile, MAX_CODES_PER_DAY } from "./profile.ts";

// Saving a phone number (profile.ts, update_profile, confirm_phone) against an in-memory
// PostgREST rather than the local Supabase stack: a number is texted a code and becomes
// the profile's `phone` only when that code is read back, by the same user, before it
// expires and within its tries. Codes texted are capped per day, a text that never went
// out doesn't count, and nothing here ever reaches another user's codes or texts them.

const env = { ...SUPABASE_ENV, TEXTBELT_KEY: "tb-test" };
const NEW = "+15035550100";
const OLD = "+15035550199";
const asUser = (clientId = "u_sam") => createToolContext({ env, clientId });
const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

type Row = Record<string, unknown>;

/** phone_verification's column defaults (supabase/migrations): an identity id, no tries yet. */
const PHONE_DEFAULTS = {
  phone_verification: (rows: readonly Row[]) => ({
    id: rows.length + 1,
    attempts: 0,
    created_at: new Date().toISOString(),
  }),
};

function backend(
  seed: { profile?: Row[]; phone_verification?: Row[] } = {},
  textbelt: unknown = { success: true },
) {
  return installFakeSupabase(
    seed,
    [(req) => (req.host === "textbelt.com" ? { body: textbelt } : undefined)],
    PHONE_DEFAULTS,
  );
}

const texts = (fake: FakeSupabase) =>
  fake.net.to("https://textbelt.com/text").map((h) => h.json as { phone: string; message: string });

/** The code in the one text sent so far. */
function textedCode(fake: FakeSupabase): string {
  const code = texts(fake)[0]?.message.match(/\d{6}/)?.[0];
  if (!code) throw new Error("no code was texted");
  return code;
}

let nextId = 100;
async function pending(clientId: string, code: string, extra: Row = {}): Promise<Row> {
  nextId += 1;
  return {
    id: nextId,
    client_id: clientId,
    phone: NEW,
    code_sha256: await hashCode(code),
    attempts: 0,
    created_at: minutes(-1),
    expires_at: minutes(9),
    ...extra,
  };
}

test("a new number is texted a code, and saved only once that code is read back", async () => {
  const fake = backend();
  const started = await runTool(
    updateProfile,
    { field: "phone", value: "(503) 555-0100" },
    asUser(),
  );
  expect(started).toMatchObject({
    verification: "code_texted",
    to: "the number ending in 0 1 0 0",
    expiresInMinutes: CODE_TTL_MS / 60_000,
  });
  expect(texts(fake)).toEqual([expect.objectContaining({ phone: NEW, key: "tb-test" })]);
  expect(profileOf(fake, "u_sam").phone).toBeUndefined();
  const stored = fake.tables.phone_verification?.[0];
  expect(JSON.stringify(stored)).not.toContain(textedCode(fake));

  const out = await runTool(confirmPhone, { code: textedCode(fake) }, asUser());
  expect(out).toEqual({ saved: "phone", number: "the number ending in 0 1 0 0" });
  expect(profileOf(fake, "u_sam").phone).toBe(NEW);
  // Spent: expired in place, so it still counts against the day.
  expect(fake.tables.phone_verification).toHaveLength(1);
  expect(await runTool(confirmPhone, { code: textedCode(fake) }, asUser())).toMatchObject({
    error: expect.stringMatching(/no code waiting/),
  });
});

test("a code texted to one user can't confirm a number for another", async () => {
  const fake = backend();
  await runTool(updateProfile, { field: "phone", value: NEW }, asUser("u_sam"));
  const out = await runTool(confirmPhone, { code: textedCode(fake) }, asUser("u_eve"));
  expect(out).toMatchObject({ error: expect.stringMatching(/no code waiting/) });
  expect(profileOf(fake, "u_eve").phone).toBeUndefined();
  expect(profileOf(fake, "u_sam").phone).toBeUndefined();
  // Reads and changes are filtered to the user; the insert carries them in its row.
  for (const r of fake
    .requests()
    .filter((q) => /^(GET|PATCH|DELETE) \/phone_verification/.test(q))) {
    expect.soft(r).toMatch(/client_id=eq\.u_(sam|eve)/);
  }
  expect(fake.tables.phone_verification?.map((r) => r.client_id)).toEqual(["u_sam"]);
});

test("a wrong code counts a try and saves nothing; the last try says to text a new one", async () => {
  const fake = backend({ phone_verification: [await pending("u_sam", "123456", { attempts: 3 })] });
  expect(await runTool(confirmPhone, { code: "000000" }, asUser())).toEqual({
    error: "That code doesn't match. They can try 1 more times.",
  });
  expect(await runTool(confirmPhone, { code: "000000" }, asUser())).toEqual({
    error: "That code doesn't match and no tries are left: offer to text a new one.",
  });
  // Out of tries, even the right code no longer works.
  expect(await runTool(confirmPhone, { code: "123456" }, asUser())).toMatchObject({
    error: expect.stringMatching(/no code waiting/),
  });
  expect(profileOf(fake, "u_sam").phone).toBeUndefined();
});

test("an expired code confirms nothing", async () => {
  const fake = backend({
    phone_verification: [await pending("u_sam", "123456", { expires_at: minutes(-1) })],
  });
  const out = await runTool(confirmPhone, { code: "123456" }, asUser());
  expect(out).toEqual({
    error: "There is no code waiting, or it expired. Offer to text a new one with update_profile.",
  });
  expect(profileOf(fake, "u_sam").phone).toBeUndefined();
});

test("the newest pending code is the one checked", async () => {
  const older = await pending("u_sam", "111111", { phone: OLD, created_at: minutes(-5) });
  const fake = backend({ phone_verification: [older, await pending("u_sam", "222222")] });
  expect(await runTool(confirmPhone, { code: "111111" }, asUser())).toMatchObject({
    error: expect.any(String),
  });
  expect(await runTool(confirmPhone, { code: "222222" }, asUser())).toMatchObject({
    saved: "phone",
  });
  expect(profileOf(fake, "u_sam").phone).toBe(NEW);
});

test(`stops texting codes after ${MAX_CODES_PER_DAY} a day, counting only this user's`, async () => {
  const rows = await Promise.all(
    Array.from({ length: MAX_CODES_PER_DAY }, (_, i) => pending("u_sam", "123456", { id: i + 1 })),
  );
  const fake = backend({ phone_verification: rows });
  const out = await runTool(updateProfile, { field: "phone", value: NEW }, asUser());
  expect(out).toEqual({
    error: "I've texted too many codes today. Ask them to try again tomorrow.",
  });
  expect(texts(fake)).toEqual([]);

  expect(
    await runTool(updateProfile, { field: "phone", value: NEW }, asUser("u_eve")),
  ).toMatchObject({
    verification: "code_texted",
  });
});

test("codes older than a day don't count against the limit", async () => {
  const rows = await Promise.all(
    Array.from({ length: MAX_CODES_PER_DAY }, () =>
      pending("u_sam", "123456", {
        created_at: minutes(-25 * 60),
        expires_at: minutes(-25 * 60 + 10),
      }),
    ),
  );
  const fake = backend({ phone_verification: rows });
  const out = await runTool(updateProfile, { field: "phone", value: NEW }, asUser());
  expect(out).toMatchObject({ verification: "code_texted" });
  expect(texts(fake)).toHaveLength(1);
});

test("the number already on file is not texted again", async () => {
  const fake = backend({ profile: profileRows("u_sam", { phone: NEW }) });
  const out = await runTool(updateProfile, { field: "phone", value: "503 555 0100" }, asUser());
  expect(out).toEqual({ saved: "phone", note: "That is already the number on file." });
  expect(texts(fake)).toEqual([]);
});

test("something that isn't a number is refused before anything is stored or sent", async () => {
  const fake = backend();
  const out = await runTool(updateProfile, { field: "phone", value: "call me maybe" }, asUser());
  expect(out).toMatchObject({ error: expect.stringMatching(/area code/) });
  expect(fake.net.hits).toEqual([]);
});

test("a text Textbelt refuses is a tool error, and its code doesn't count", async () => {
  const fake = backend({}, { success: false, error: "Out of quota" });
  const out = await runTool(updateProfile, { field: "phone", value: NEW }, asUser());
  expect(out).toMatchObject({
    error: expect.stringMatching(/^Could not text a code: .*Out of quota/),
  });
  expect(fake.tables.phone_verification).toEqual([]);
});

test("with texting not set up, no code is stored", async () => {
  const fake = backend();
  const ctx = createToolContext({ env: SUPABASE_ENV, clientId: "u_sam" });
  const out = await runTool(updateProfile, { field: "phone", value: NEW }, ctx);
  expect(out).toMatchObject({ error: expect.stringMatching(/TEXTBELT_KEY/) });
  expect(fake.tables.phone_verification).toEqual([]);
  expect(texts(fake)).toEqual([]);
});

test("clearing the phone forgets only this user's number", async () => {
  const fake = backend({
    profile: [...profileRows("u_sam", { phone: NEW }), ...profileRows("u_eve", { phone: OLD })],
  });
  expect(await runTool(updateProfile, { field: "phone", value: null }, asUser())).toEqual({
    cleared: "phone",
  });
  expect(profileOf(fake, "u_sam").phone).toBeUndefined();
  expect(profileOf(fake, "u_eve").phone).toBe(OLD);
});

test("confirm_phone refuses a session with no user", async () => {
  const fake = backend();
  const out = await runTool(confirmPhone, { code: "123456" }, createToolContext({ env }));
  expect(out).toMatchObject({ error: expect.stringMatching(/signed in/) });
  expect(fake.net.hits).toEqual([]);
});

test("an insert that echoes no row still reports the failed text, deleting nothing", async () => {
  const fake = installFakeSupabase({}, [
    (req) =>
      req.method === "POST" && req.pathname.endsWith("/phone_verification")
        ? { status: 201, body: [] }
        : undefined,
    (req) =>
      req.host === "textbelt.com" ? { body: { success: false, error: "Bad number" } } : undefined,
  ]);
  const out = await runTool(updateProfile, { field: "phone", value: NEW }, asUser());
  expect(out).toMatchObject({ error: expect.stringMatching(/Bad number/) });
  expect(fake.net.to("DELETE supabase.test")).toEqual([]);
});

test("the prompt says an email is saved without ever showing it", () => {
  const text = describeProfile({ email: "sam@example.com" });
  expect(text).toMatch(/email_me/);
  expect(text).not.toContain("sam@example.com");
});
