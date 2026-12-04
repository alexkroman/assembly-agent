import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { describe, expect, test } from "vitest";
import { installFakeSupabase, SUPABASE_ENV } from "../../test/helpers/supabase.ts";
import forgetTool from "../../tools/forget.ts";
import { withoutForgotten } from "../../workflows/memorize.ts";
import { owned } from "../profile.ts";
import { forget, withoutQuotes } from "./forget.ts";

// Forgetting (forget.ts, tools/forget.ts): every line holding a quoted word goes, from
// every memory file and every saved line of a past conversation, case-insensitively;
// what's left of each file stays. Nothing forgotten is echoed back, and the
// after-conversation run leaves this conversation's own mention of it out.

const env = SUPABASE_ENV;
const sam = owned({ env }, "u_sam");
const DAY = "memory/2026-12-01.md";
const files = (db: ReturnType<typeof installFakeSupabase>, client = "u_sam") =>
  Object.fromEntries(
    (db.tables.memory_files ?? [])
      .filter((r) => r.client_id === client)
      .map((r) => [String(r.path), String(r.content)]),
  );

describe("withoutQuotes", () => {
  test("drops each line holding a quote, any case; a root file keeps its title", () => {
    const out = withoutQuotes("MEMORY.md", "# Memory\n- Sees DR. PATEL Tuesdays\n- Likes tea\n", [
      "dr. patel",
    ]);
    expect(out).toEqual({ content: "# Memory\n- Likes tea\n", removed: 1, whole: false });
    // Even when the title itself holds the quote: a root file is never emptied.
    expect(withoutQuotes("MEMORY.md", "# Memory\n- tea\n", ["memory"])).toEqual({
      content: "# Memory\n- tea\n",
      removed: 0,
      whole: false,
    });
  });

  test("a routine named for the thing goes whole; one only mentioning it is edited", () => {
    const named = "# Calling Dr. Patel\nWhen: they ask to call Dr. Patel\n\n1. Ask for Amy\n";
    expect(withoutQuotes("routines/calling-dr-patel.md", named, ["Patel"])).toEqual({
      content: "",
      removed: 3,
      whole: true,
    });
    const mentions =
      "# Booking a table\nWhen: any booking\n\n1. Not near Dr. Patel's\n2. A booth\n";
    expect(withoutQuotes("routines/booking-a-table.md", mentions, ["patel"])).toMatchObject({
      content: "# Booking a table\nWhen: any booking\n\n2. A booth\n",
      whole: false,
    });
  });

  test("a daily note left with only headings and markers goes whole", () => {
    const note = "<!-- session:s1 -->\n### 09:00\n- Asked about Dr. Patel\n<!-- /session -->\n";
    expect(withoutQuotes(DAY, note, ["patel"])).toMatchObject({ removed: 1, whole: true });
  });
});

describe("forget", () => {
  test("cleans every file and past conversation of the user, and only theirs", async () => {
    const db = installFakeSupabase({
      memory_files: [
        {
          client_id: "u_sam",
          path: "MEMORY.md",
          content: "# Memory\n- Therapy on Tuesdays\n- Tea\n",
        },
        { client_id: "u_sam", path: "USER.md", content: "# User\n- Night shifts\n" },
        {
          client_id: "u_sam",
          path: DAY,
          content: "<!-- session:s1 -->\n### 09:00\n- Booked THERAPY\n<!-- /session -->\n",
        },
        {
          client_id: "u_sam",
          path: "memory/2026-11-30.md",
          content: "### 10:00\n- therapy*notes\n- Weather\n",
        },
        { client_id: "u_kim", path: "MEMORY.md", content: "# Memory\n- Therapy\n" },
      ],
      conversation_turns: [
        { client_id: "u_sam", day: DAY, at: "1", role: "user", text: "book my therapy" },
        {
          client_id: "u_sam",
          day: "memory/2026-11-29.md",
          at: "2",
          role: "user",
          text: "My Therapy ran late",
        },
        {
          client_id: "u_sam",
          day: "memory/2026-11-29.md",
          at: "3",
          role: "user",
          text: "what's the weather",
        },
        { client_id: "u_kim", day: DAY, at: "4", role: "user", text: "therapy" },
      ],
    });
    // A quote with LIKE's wildcards in it still finds its line. `said` counts one: the
    // deleted note had already taken its own day's line with it.
    expect(await forget(sam, ["therapy", "therapy*notes"])).toEqual({
      edited: 2,
      deleted: 1,
      lines: 3,
      said: 1,
    });
    expect(files(db)).toEqual({
      "MEMORY.md": "# Memory\n- Tea\n",
      "USER.md": "# User\n- Night shifts\n",
      "memory/2026-11-30.md": "### 10:00\n- Weather\n",
    });
    expect(files(db, "u_kim")).toEqual({ "MEMORY.md": "# Memory\n- Therapy\n" });
    // The deleted note's day went with it; the rest of what was said stays.
    expect(db.tables.conversation_turns?.map((r) => r.at)).toEqual(["3", "4"]);
  });
});

describe("the forget tool", () => {
  const asSam = () => createToolContext({ clientId: "u_sam", env });

  test("answers in counts only, never the forgotten words", async () => {
    installFakeSupabase({
      memory_files: [
        { client_id: "u_sam", path: "MEMORY.md", content: "# Memory\n- Sees Dr. Patel\n" },
      ],
    });
    const out = await runTool(forgetTool, { quotes: ["Dr. Patel"] }, asSam());
    expect(out).toEqual({
      edited: 1,
      deleted: 0,
      lines: 1,
      said: 0,
      note: "Done. Don't repeat what was forgotten.",
    });
    expect(JSON.stringify(out)).not.toContain("Patel");
  });

  test("says when nothing held the words", async () => {
    installFakeSupabase();
    expect(await runTool(forgetTool, { quotes: ["Dr. Patel"] }, asSam())).toMatchObject({
      lines: 0,
      said: 0,
      note: expect.stringContaining("Nothing in memory held those words"),
    });
  });

  test("refuses without a signed-in session, and touches nothing", async () => {
    const db = installFakeSupabase();
    expect(
      await runTool(forgetTool, { quotes: ["Dr. Patel"] }, createToolContext({ env })),
    ).toHaveProperty("error");
    expect(db.requests()).toEqual([]);
  });
});

describe("withoutForgotten", () => {
  type M = { role: "user" | "assistant"; content: string; at?: number };
  const convo: M[] = [
    { role: "user", content: "what's the weather", at: 1 },
    { role: "assistant", content: "Sunny.", at: 2 },
    { role: "user", content: "forget about my appointment with her", at: 3 },
    { role: "assistant", content: "Done, it's gone.", at: 5 },
    { role: "user", content: "and is Dr. Patel open Monday?", at: 6 },
    { role: "assistant", content: "I'll check.", at: 7 },
  ];

  test("without a forget call, the conversation is kept whole", () => {
    expect(withoutForgotten(convo, [{ name: "remind_me", args: {}, at: 4 }])).toEqual(convo);
  });

  test("drops the request, the reply and every line holding a quote", () => {
    const out = withoutForgotten(convo, [
      { name: "forget", args: { quotes: ["dr. PATEL", 7, ""] }, at: 4 },
    ]);
    expect(out.map((m) => m.content)).toEqual(["what's the weather", "Sunny.", "I'll check."]);
  });

  test("a call whose arguments the log lost, or with nothing around it, drops what it can", () => {
    const lines: M[] = [{ role: "assistant", content: "Hello." }];
    expect(withoutForgotten(lines, [{ name: "forget", args: undefined, at: 4 }])).toEqual(lines);
    const asked: M[] = [{ role: "user", content: "forget it" }];
    expect(withoutForgotten(asked, [{ name: "forget", args: { quotes: "x" }, at: 4 }])).toEqual([]);
  });
});
