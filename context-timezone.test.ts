import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { expect, test, vi } from "vitest";
import { sessionContext } from "./context.ts";

// The browser's zone arrives as the socket's ?tz= (aai-ui sends it on every connect). The
// session start keeps it on the profile, for the reminders, alerts and app jobs that run
// with no session, and leaves saying the time to the SDK's prompt, which does when a zone
// was reported.
vi.mock("@alexkroman1/aai", async (original) => ({
  ...(await original<typeof import("@alexkroman1/aai")>()),
  sessionClientTimeZone: (ctx: { sessionId: string }) =>
    ({ paris: "Europe/Paris", chicago: "America/Chicago" })[ctx.sessionId],
}));

const env = { SUPABASE_URL: "http://supabase.test", SUPABASE_SECRET_KEY: "sb_secret_test" };
const signal = new AbortController().signal;
const saved = [{ key: "timezone", value: "America/Chicago" }];

function backend(writeStatus = 201) {
  return installStubFetchRoutes({
    "GET supabase.test": (req) => ({ body: req.pathname.endsWith("/profile") ? saved : [] }),
    "POST supabase.test": { status: writeStatus },
  });
}
const writes = (net: ReturnType<typeof backend>) =>
  net.hits.filter((h) => h.method === "POST" && h.url.includes("/profile"));

test("a newly reported zone is saved on the profile, and the SDK says the time", async () => {
  const net = backend();
  const ctx = await sessionContext({ sessionId: "paris", clientId: "u_1", env, signal });
  expect(writes(net).map((h) => h.json)).toEqual([
    [expect.objectContaining({ client_id: "u_1", key: "timezone", value: "Europe/Paris" })],
  ]);
  expect(ctx.instructions).not.toMatch(/It is now/);
});

test("the zone already saved is not written again", async () => {
  const net = backend();
  await sessionContext({ sessionId: "chicago", clientId: "u_1", env, signal });
  expect(writes(net)).toEqual([]);
});

test("a failed save never stops the session", async () => {
  backend(500);
  const ctx = await sessionContext({ sessionId: "paris", clientId: "u_1", env, signal });
  expect(ctx.instructions).toBeDefined();
});

test("with no zone reported (a speaker, a call), the saved one tells the time", async () => {
  const net = backend();
  const ctx = await sessionContext({ sessionId: "phone-1", clientId: "u_1", env, signal });
  expect(ctx.instructions).toMatch(/^It is now .* \(America\/Chicago, their time zone\)\./);
  expect(writes(net)).toEqual([]);
});
