import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { expect, test } from "vitest";
import searchMemory from "./tools/search_memory.ts";

const env = { SUPABASE_URL: "http://supabase.test", SUPABASE_SECRET_KEY: "sb_secret_test" };

/** The two searches: the notes' (search_memory) and the lines' (search_turns). */
function searches(notes: unknown[], lines: unknown[] | "down" = []) {
  return installStubFetchRoutes({
    "POST supabase.test": (req) => {
      if (req.pathname.endsWith("/rpc/search_memory")) return { body: notes };
      if (lines === "down") return { status: 500, body: { message: "boom" } };
      return { body: lines };
    },
  });
}

test("searches only this user's memory, and cleans the snippets", async () => {
  const net = searches([
    {
      path: "memory/2026-11-03.md",
      snippet: "<!-- session:s1 -->- Called the <b>plumber</b> about the leak",
    },
  ]);
  const out = await runTool(
    searchMemory,
    { query: "plumber" },
    createToolContext({ env, clientId: "u_me" }),
  );
  expect(out).toEqual({
    matches: [{ path: "memory/2026-11-03.md", snippet: "- Called the plumber about the leak" }],
    said: [],
  });
  // Both searches are this user's, with the same words.
  for (const call of net.to("POST supabase.test")) {
    expect(JSON.parse(String(call.body))).toMatchObject({
      p_client_id: "u_me",
      p_query: "plumber",
    });
  }
  expect(net.to("POST supabase.test")).toHaveLength(2);
});

test("finds what was said, with the line it answered, when the note summarized it away", async () => {
  searches(
    [],
    [
      {
        session_id: "s9",
        day: "memory/2026-11-20.md",
        at: "2026-11-20T19:02:00Z",
        role: "assistant",
        text: "The closest Thai place  open late is Kin Khao, on Mason Street.",
        before_role: "user",
        before: "Find me Thai food open late",
      },
    ],
  );
  const out = await runTool(
    searchMemory,
    { query: "Thai restaurant" },
    createToolContext({ env, clientId: "u_me" }),
  );
  expect(out).toEqual({
    matches: [],
    said: [
      {
        day: "2026-11-20",
        just_before: "they said: Find me Thai food open late",
        line: "you said: The closest Thai place open late is Kin Khao, on Mason Street.",
      },
    ],
  });
});

test("the lines' search failing leaves the notes' answer standing", async () => {
  searches([{ path: "memory/2026-11-03.md", snippet: "plumber" }], "down");
  const out = await runTool(
    searchMemory,
    { query: "plumber" },
    createToolContext({ env, clientId: "u_me" }),
  );
  expect(out).toMatchObject({ matches: [{ path: "memory/2026-11-03.md" }], said: [] });
});

test("any of the words matches, not all of them", async () => {
  const { anyOf } = await import("./tools/search_memory.ts");
  expect(anyOf("dog name allergy, cannot eat")).toBe("dog or name or allergy or cannot or eat");
  expect(anyOf("Sam's birthday")).toBe("sam or birthday");
});

test("no match is said plainly; no user, no search", async () => {
  installStubFetchRoutes({ "POST supabase.test": { body: [] } });
  const none = await runTool(
    searchMemory,
    { query: "zebra" },
    createToolContext({ env, clientId: "u_me" }),
  );
  expect(none).toMatchObject({ error: expect.stringContaining("not the same as not knowing") });
  const anon = await runTool(searchMemory, { query: "zebra" }, createToolContext({ env }));
  expect(anon).toMatchObject({ error: expect.any(String) });
});
