import { beforeEach, expect, test, vi } from "vitest";
import { owned } from "./profile.ts";
import { installFakeSupabase, SUPABASE_ENV } from "./test-supabase.ts";
import { deleteDayLines, MAX_LINE_CHARS, redact, saveLines } from "./turns.ts";

// turns.ts: a conversation's lines, kept searchable under their day's note.

beforeEach(() => {
  for (const [k, v] of Object.entries(SUPABASE_ENV)) vi.stubEnv(k, v);
});

const sam = owned({ env: SUPABASE_ENV }, "u_sam");
const at = Date.parse("2026-11-20T19:00:00Z");
const DAY = "memory/2026-11-20.md";

test("saved under the user and the day; a retry adds nothing; long lines are cut", async () => {
  const db = installFakeSupabase();
  const lines = [
    { role: "user" as const, content: "Find me Thai food", at },
    { role: "assistant" as const, content: "x".repeat(3000), at: at + 1000 },
    { role: "user" as const, content: "   ", at: at + 2000 },
  ];
  await saveLines(sam, { sessionId: "s1", day: DAY, lines });
  await saveLines(sam, { sessionId: "s1", day: DAY, lines });
  const rows = db.tables.conversation_turns ?? [];
  expect(rows).toHaveLength(2);
  for (const r of rows) expect(r).toMatchObject({ client_id: "u_sam", session_id: "s1", day: DAY });
  expect(String(rows[1]?.text)).toHaveLength(MAX_LINE_CHARS);
  // The upsert key is what makes the retry a no-op in PostgREST.
  expect(db.requests()[0]).toContain("on_conflict=client_id,session_id,at,role");
});

test("a code or number read aloud is never kept; times, years and prices are", async () => {
  expect(redact("The code is 482 913, and my card is 4111-1111-1111-1111.")).toBe(
    "The code is [number], and my card is [number].",
  );
  expect(redact("Call 415 555 0134 at 7:30 in 2026, it was $45.")).toBe(
    "Call [number] at 7:30 in 2026, it was $45.",
  );
  const db = installFakeSupabase();
  await saveLines(sam, {
    sessionId: "s1",
    day: DAY,
    lines: [{ role: "user", content: "It's 123456", at }],
  });
  expect(db.tables.conversation_turns?.[0]?.text).toBe("It's [number]");
});

test("forgetting a day deletes only that day's lines, and only this user's", async () => {
  const row = (client_id: string, day: string) => ({ client_id, day, session_id: "s", text: "hi" });
  const db = installFakeSupabase({
    conversation_turns: [
      row("u_sam", DAY),
      row("u_sam", "memory/2026-11-21.md"),
      row("u_kim", DAY),
    ],
  });
  await deleteDayLines(sam, DAY);
  expect(db.tables.conversation_turns).toEqual([
    row("u_sam", "memory/2026-11-21.md"),
    row("u_kim", DAY),
  ]);
});
