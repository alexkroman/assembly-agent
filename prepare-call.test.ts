import { createToolContext, runTool, toolInputIssues } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { expect, test } from "vitest";
import prepareCall, { MAX_OFFERED_TIMES } from "./tools/prepare_call.ts";

// A call that schedules something offers at most three times, and only the ones given.

const env = { SUPABASE_URL: "http://supabase.test", SUPABASE_SECRET_KEY: "sb_secret_test" };
const base = {
  callee: "Dr. Lee's office",
  phone: "503 555 0199",
  goal: "book a cleaning appointment",
};

test("more than three times can't even be asked for", async () => {
  expect(MAX_OFFERED_TIMES).toBe(3);
  const four = { ...base, offer_times: ["Mon 9 AM", "Mon 2 PM", "Tue 9 AM", "Tue 2 PM"] };
  expect(await toolInputIssues(prepareCall, four)).toBeDefined();
  expect(
    await toolInputIssues(prepareCall, { ...base, offer_times: four.offer_times.slice(0, 3) }),
  ).toBeUndefined();
});

test("the brief offers only the given times, in order, and nothing else", async () => {
  const net = installStubFetchRoutes({
    "GET supabase.test": { body: [{ key: "name", value: "Robin" }] },
    "POST supabase.test": { status: 201 },
  });
  const ctx = createToolContext({ env, clientId: "u_me" });
  const out = await runTool(
    prepareCall,
    { ...base, offer_times: ["Thursday 3 PM", "Friday 10 AM", "Friday 2 PM"] },
    ctx,
  );
  const [draft] = net.to("POST supabase.test");
  const brief = JSON.stringify(draft?.body);
  expect(brief).toContain(
    "Offer only these times, one at a time, in this order: Thursday 3 PM; Friday 10 AM; Friday 2 PM",
  );
  expect(brief).toContain("Propose no other time");
  expect(JSON.stringify(out)).toContain(
    "I'll offer only these times: Thursday 3 PM, Friday 10 AM or Friday 2 PM.",
  );
});
