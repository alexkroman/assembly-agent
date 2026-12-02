import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { expect, test } from "vitest";
import updateCall from "./tools/update_call.ts";

const env = { SUPABASE_URL: "http://supabase.test", SUPABASE_SECRET_KEY: "sb_secret_test" };

test("passes an update to this user's live call", async () => {
  const net = installStubFetchRoutes({ "POST supabase.test": () => Response.json("call_1") });
  const out = await runTool(
    updateCall,
    { update: "four o'clock works" },
    createToolContext({ env, clientId: "u_me" }),
  );
  expect(out).toEqual({ passed_on: "four o'clock works" });
  const [rpc] = net.to("POST supabase.test");
  expect(String(rpc?.url)).toContain("/rpc/add_call_update");
  expect(JSON.parse(String(rpc?.body))).toEqual({
    p_client_id: "u_me",
    p_text: "four o'clock works",
  });
});

test("no live call says so", async () => {
  installStubFetchRoutes({ "POST supabase.test": () => Response.json(null) });
  const out = await runTool(
    updateCall,
    { update: "hi" },
    createToolContext({ env, clientId: "u_me" }),
  );
  expect(out).toMatchObject({ error: expect.stringContaining("no call in progress") });
});
