import type { RouteRequest } from "@alexkroman1/aai";
import { createRouteContext } from "@alexkroman1/aai/testing";
import { expect, test, vi } from "vitest";
import { routes } from "./routes.ts";

// A finished job's answer, said inside the user's LIVE conversation: only into one of
// their own sessions, and only while it is live.

const say = routes["POST /say"];
if (!say) throw new Error("no POST /say route");

function request(clientId: string, body: unknown): RouteRequest {
  return {
    method: "POST",
    path: "/say",
    params: {},
    query: {},
    headers: {},
    body,
    clientId,
  } as RouteRequest;
}

function context(live: boolean) {
  const spoken = vi.fn();
  const ctx = createRouteContext({
    clientTranscript: async (clientId: string) => ({
      sessions:
        clientId === "u_me" ? [{ sessionId: "s-mine", startedAt: Date.now(), messages: [] }] : [],
    }),
    speech: (sessionId: string) =>
      live && sessionId === "s-mine"
        ? ({
            say: (text: string) => {
              spoken(text);
              return { done: Promise.resolve("played") };
            },
          } as never)
        : undefined,
  } as never);
  return { ctx, spoken };
}

test("says the answer in the user's own live session", async () => {
  const { ctx, spoken } = context(true);
  const out = await say(
    request("u_me", { sessionId: "s-mine", text: "Your next meeting is at 3." }),
    ctx,
  );
  expect(out).toEqual({ said: true });
  expect(spoken).toHaveBeenCalledWith("Your next meeting is at 3.");
});

test("never into someone else's session", async () => {
  const { ctx, spoken } = context(true);
  const out = await say(request("u_other", { sessionId: "s-mine", text: "hi" }), ctx);
  expect(out).toEqual({ said: false });
  expect(spoken).not.toHaveBeenCalled();
});

test("a session that is no longer live says nothing", async () => {
  const { ctx, spoken } = context(false);
  const out = await say(request("u_me", { sessionId: "s-mine", text: "hi" }), ctx);
  expect(out).toEqual({ said: false });
  expect(spoken).not.toHaveBeenCalled();
});
