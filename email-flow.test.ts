import { createWorkflowContext } from "@alexkroman1/aai/testing";
import { installStubClientInbox, installStubSpeech } from "@alexkroman1/aai/testing/vitest";
import { afterEach, expect, test, vi } from "vitest";
import { GMAIL_SEND, MAX_EMAIL_CHARS } from "./email.ts";
import { installFetchRoutes } from "./test-fetch.ts";
import { emailFlow } from "./workflows/email.ts";

// The email run with its send step actually run against fake Supabase and Composio: it
// goes to the user's own saved address, a long body is cut, and a send Gmail refused for
// a reason other than a missing connection is said on the speaker with Gmail's reason.

const env = {
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_SECRET_KEY: "sb-test",
  COMPOSIO_API_KEY: "ak_test",
};

afterEach(() => vi.unstubAllEnvs());

function fake(error: string | null) {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return installFetchRoutes({
    "http://supabase.test/rest/v1/profile": (req) => ({
      body:
        req.searchParams.get("client_id") === "eq.kitchen"
          ? [{ key: "email", value: "sam@example.com" }]
          : [],
    }),
    "supabase.test": { body: [] },
    "POST backend.composio.dev": (req) =>
      req.pathname.endsWith("/tool_router/session")
        ? { body: { session_id: "trs_e" } }
        : req.pathname.endsWith("/execute")
          ? { body: { data: {}, error, log_id: "log_e" } }
          : undefined,
  });
}

test("the run sends to this user's saved address, cutting a long body", async () => {
  const net = fake(null);
  const ctx = createWorkflowContext();
  const out = await emailFlow(
    { clientId: "kitchen", subject: "Notes", body: "x".repeat(MAX_EMAIL_CHARS + 50) },
    ctx,
  );
  expect(out).toEqual({ sent: true, to: "sam@example.com" });
  const [sent] = net.hits.filter((h) => h.pathname.endsWith("/execute")).map((h) => h.json);
  expect(sent).toMatchObject({
    tool_slug: GMAIL_SEND,
    arguments: { recipient_email: "sam@example.com", subject: "Notes" },
  });
  const body = (sent as { arguments: { body: string } }).arguments.body;
  expect(body).toHaveLength(MAX_EMAIL_CHARS);
  expect(ctx.steps.map((s) => s.name)).toEqual(["send"]);
});

test("a send Gmail refused is said with its reason, marked as a failure", async () => {
  fake("Rate limit exceeded for this mailbox");
  installStubSpeech({ pcmBytes: 3200 });
  const inbox = installStubClientInbox();
  const ctx = createWorkflowContext({ runId: "wrun_m" });
  const out = await emailFlow({ clientId: "kitchen", subject: "Notes", body: "b" }, ctx);
  expect(out).toEqual({
    sent: false,
    why: "The email didn't send: Rate limit exceeded for this mailbox",
  });
  expect(inbox.calls).toHaveLength(1);
  expect(inbox.calls[0]?.clientId).toBe("kitchen");
  expect(inbox.calls[0]?.notice).toMatchObject({
    id: "wrun_m:failed",
    event: "email",
    data: {
      failed: true,
      said: "I couldn't email you \"Notes\". The email didn't send: Rate limit exceeded for this mailbox",
    },
  });
});
