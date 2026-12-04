import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { expect, test, vi } from "vitest";
import { sessionContext } from "./context.ts";

// The socket's ?location= (the browser's live fix) and the saved home address both want
// the session's location slot, and sessionContext's answer REPLACES the socket's. So it
// must answer the home address only when the page reported no live location.
vi.mock("@alexkroman1/aai", async (original) => ({
  ...(await original<typeof import("@alexkroman1/aai")>()),
  sessionClientLocation: (ctx: { sessionId: string }) =>
    ctx.sessionId === "live-1" ? "45.5152,-122.6784" : undefined,
}));

const env = { SUPABASE_URL: "http://supabase.test", SUPABASE_SECRET_KEY: "sb_secret_test" };
const signal = new AbortController().signal;
const home = [{ key: "home_address", value: "742 Evergreen Terrace, Springfield" }];

function backend() {
  installStubFetchRoutes({
    "GET supabase.test": (req) => ({ body: req.pathname.endsWith("/profile") ? home : [] }),
    "POST supabase.test": { status: 201 },
  });
}

test("with a live location, the session keeps it and is told it", async () => {
  backend();
  const ctx = await sessionContext({ sessionId: "live-1", clientId: "u_1", env, signal });
  expect(ctx.location).toBeUndefined();
  expect(ctx.instructions).toMatch(/right now at 45\.5152,-122\.6784/);
});

test("without one, the saved home address is the session's location", async () => {
  backend();
  const ctx = await sessionContext({ sessionId: "s-2", clientId: "u_1", env, signal });
  expect(ctx.location).toBe("742 Evergreen Terrace, Springfield");
  expect(ctx.instructions).not.toMatch(/right now at/);
});
