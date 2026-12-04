import { expect, test } from "vitest";
import { installFakeSupabase, SUPABASE_ENV } from "../test/helpers/supabase.ts";
import { owned } from "./profile.ts";
import { saveLines } from "./turns.ts";

// turns.ts saveLines: a conversation in which nothing was said (only blank lines, or no
// lines at all) writes nothing, rather than an empty insert.

test("a conversation with nothing said saves nothing", async () => {
  const db = installFakeSupabase();
  const me = owned({ env: SUPABASE_ENV }, "u_me");
  const day = "memory/2026-11-20.md";
  await saveLines(me, { sessionId: "s1", day, lines: [] });
  await saveLines(me, { sessionId: "s2", day, lines: [{ role: "user", content: "  \n ", at: 0 }] });
  expect(db.requests()).toEqual([]);
});
