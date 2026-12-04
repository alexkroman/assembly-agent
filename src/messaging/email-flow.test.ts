import { createWorkflowContext } from "@alexkroman1/aai/testing";
import { installStubClientInbox, installStubSpeech } from "@alexkroman1/aai/testing/vitest";
import { afterEach, expect, test, vi } from "vitest";
import { noticesOf } from "../../test/helpers/notices.ts";
import { installFakeSupabase, profileRows, stubSupabaseEnv } from "../../test/helpers/supabase.ts";
import { emailFlow } from "../../workflows/email.ts";
import { GMAIL_SEND, MAX_EMAIL_CHARS } from "./email.ts";

// The email run with its send step actually run against fake Supabase and Composio: it
// goes to the user's own saved address, a long body is cut, and a send Gmail refused for
// a reason other than a missing connection is queued for the agent with Gmail's reason.

afterEach(() => vi.unstubAllEnvs());

/** Supabase with this user's (and another's) saved address; Composio's send answering `error`. */
function fake(error: string | null) {
  stubSupabaseEnv({ COMPOSIO_API_KEY: "ak_test" });
  const profile = [
    ...profileRows("kitchen", { email: "sam@example.com" }),
    ...profileRows("u_other", { email: "kim@example.com" }),
  ];
  return installFakeSupabase({ profile }, [
    (req) => {
      if (req.method !== "POST" || req.host !== "backend.composio.dev") return;
      if (req.pathname.endsWith("/tool_router/session")) return { body: { session_id: "trs_e" } };
      if (req.pathname.endsWith("/execute")) return { body: { data: {}, error, log_id: "log_e" } };
    },
  ]);
}

test("the run sends to this user's saved address, cutting a long body", async () => {
  const { net } = fake(null);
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

test("a send Gmail refused is queued with its reason, marked as a failure", async () => {
  const db = fake("Rate limit exceeded for this mailbox");
  const speech = installStubSpeech();
  const inbox = installStubClientInbox();
  const ctx = createWorkflowContext({ runId: "wrun_m" });
  const out = await emailFlow({ clientId: "kitchen", subject: "Notes", body: "b" }, ctx);
  expect(out).toEqual({
    sent: false,
    why: "The email didn't send: Rate limit exceeded for this mailbox",
  });
  expect(noticesOf(db)).toEqual([
    expect.objectContaining({
      client_id: "kitchen",
      id: "wrun_m:failed",
      event: "email",
      text: "I couldn't email you \"Notes\". The email didn't send: Rate limit exceeded for this mailbox",
      data: { failed: true },
    }),
  ]);
  // The page is only woken to fetch it; nothing is synthesized or spoken here.
  expect(inbox.calls).toEqual([
    {
      clientId: "kitchen",
      notice: { id: "wrun_m:failed", event: "notice", data: { event: "email" } },
    },
  ]);
  expect(speech.calls).toEqual([]);
});
