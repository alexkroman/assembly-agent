import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { expect, test } from "vitest";
import { installFetchRoutes } from "./test-fetch.ts";
import searchMemory from "./tools/search_memory.ts";

const env = { SUPABASE_URL: "http://supabase.test", SUPABASE_SECRET_KEY: "sb_secret_test" };

test("searches only this user's memory, and cleans the snippets", async () => {
  const net = installFetchRoutes({
    "POST supabase.test": {
      body: [
        {
          path: "memory/2026-11-03.md",
          snippet: "<!-- session:s1 -->- Called the <b>plumber</b> about the leak",
        },
      ],
    },
  });
  const out = await runTool(
    searchMemory,
    { query: "plumber" },
    createToolContext({ env, clientId: "u_me" }),
  );
  expect(out).toEqual({
    matches: [{ path: "memory/2026-11-03.md", snippet: "- Called the plumber about the leak" }],
  });
  const [call] = net.to("POST supabase.test");
  expect(JSON.parse(String(call?.body))).toMatchObject({ p_client_id: "u_me", p_query: "plumber" });
});

test("any of the words matches, not all of them", async () => {
  const { anyOf } = await import("./tools/search_memory.ts");
  expect(anyOf("dog name allergy, cannot eat")).toBe("dog or name or allergy or cannot or eat");
  expect(anyOf("Sam's birthday")).toBe("sam or birthday");
});

test("no match is said plainly; no user, no search", async () => {
  installFetchRoutes({ "POST supabase.test": { body: [] } });
  const none = await runTool(
    searchMemory,
    { query: "zebra" },
    createToolContext({ env, clientId: "u_me" }),
  );
  expect(none).toMatchObject({ error: expect.stringContaining("not the same as not knowing") });
  const anon = await runTool(searchMemory, { query: "zebra" }, createToolContext({ env }));
  expect(anon).toMatchObject({ error: expect.any(String) });
});
