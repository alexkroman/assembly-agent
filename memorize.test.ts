import {
  createWorkflowContext,
  stubClientTranscript,
  stubGatewayRoute,
} from "@alexkroman1/aai/testing";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DEFAULT_CONTENT } from "./memory.ts";
import { installFakeSupabase, SUPABASE_ENV } from "./test-supabase.ts";
import { memorizeFlow } from "./workflows/memorize.ts";
import {
  DREAM_SYSTEM,
  ROUTINE_SYSTEM,
  SESSION_NOTE_SYSTEM,
  TIDY_SYSTEM,
} from "./workflows/memorize-prompts.ts";

// The dream (workflows/memorize.ts): after a conversation, its section of the day's note,
// the watermark, and MEMORY.md — rewritten only when the model says something lasting
// changed. Supabase is the in-memory fake; the gateway answers in order (note, dream).

const CLIENT = "u_sam";
const started = new Date("2026-12-01T17:00:00Z").getTime();
const day = `memory/${new Date(started).toLocaleDateString("en-CA")}.md`;

let transcript: ReturnType<typeof stubClientTranscript>;
beforeEach(() => {
  for (const [k, v] of Object.entries(SUPABASE_ENV)) vi.stubEnv(k, v);
  vi.stubEnv("ASSEMBLYAI_API_KEY", "test-key");
});
afterEach(() => {
  transcript?.restore();
  vi.unstubAllEnvs();
});

function said(...turns: [role: "user" | "assistant", text: string][]) {
  transcript = stubClientTranscript({
    sessions: [
      {
        sessionId: "s1",
        startedAt: started,
        lastEventIndex: turns.length * 2,
        messages: turns.map(([role, text], i) => ({ role, text, at: started + i * 1000 })),
        tools: [],
      },
    ],
  });
}

/**
 * The fake Supabase with a scripted model in front of it; returns both. The model answers
 * in order (note, dream, routine); a routine nobody scripted is "none".
 */
function world(seed: Parameters<typeof installFakeSupabase>[0], replies: readonly string[]) {
  const gateway = stubGatewayRoute(
    replies.length ? [...replies, JSON.stringify({ action: "none" })] : ["{}"],
  );
  const db = installFakeSupabase(seed, [(req) => gateway.route(req)]);
  return { db, gateway: gateway.calls };
}

const run = (throughEvent = 9) =>
  memorizeFlow({ clientId: CLIENT, sessionId: "s1", throughEvent }, createWorkflowContext());

test("writes the conversation into today's note and folds what lasts into MEMORY.md", async () => {
  said(["user", "Biscuit can't have chicken, he's allergic."], ["assistant", "Got it."]);
  const { db, gateway } = world({}, [
    JSON.stringify({ note: "### 09:00\n- Said Biscuit the dog is allergic to chicken." }),
    JSON.stringify({
      changed: true,
      memory: "# Memory\n\n- Biscuit the dog is allergic to chicken",
    }),
  ]);

  expect(await run()).toEqual({ turns: 2, noted: true, memoryChanged: true });

  const files = new Map((db.tables.memory_files ?? []).map((r) => [r.path, r]));
  expect(String(files.get(day)?.content)).toContain("<!-- session:s1 -->");
  expect(String(files.get(day)?.content)).toContain("allergic to chicken");
  expect(files.get("MEMORY.md")?.content).toBe(
    "# Memory\n\n- Biscuit the dog is allergic to chicken\n",
  );
  for (const row of db.tables.memory_files ?? []) expect(row.client_id).toBe(CLIENT);
  // The lines themselves are kept, searchable, under this user and this day's note.
  expect(db.tables.conversation_turns).toEqual([
    expect.objectContaining({ client_id: CLIENT, session_id: "s1", day, role: "user" }),
    expect.objectContaining({ client_id: CLIENT, session_id: "s1", day, role: "assistant" }),
  ]);
  expect(db.tables.conversation_turns?.[0]?.text).toBe(
    "Biscuit can't have chicken, he's allergic.",
  );
  expect(db.tables.memory_sessions).toEqual([
    expect.objectContaining({ client_id: CLIENT, session_id: "s1", through_event: 9, day }),
  ]);
  // The transcript read is this user's, and each call had its own prompt.
  expect(transcript.calls[0]?.clientId).toBe(CLIENT);
  expect(gateway[0]?.system).toContain(SESSION_NOTE_SYSTEM);
  expect(gateway[1]?.system).toContain(DREAM_SYSTEM);
  expect(gateway[0]?.prompt).toContain("Biscuit can't have chicken");
  expect(gateway[1]?.prompt).toContain(DEFAULT_CONTENT["MEMORY.md"].trim());
});

test("MEMORY.md is left alone when the dream says nothing changed", async () => {
  said(["user", "What's the weather?"], ["assistant", "Sunny, 18 degrees."]);
  const { db } = world(
    {
      memory_files: [
        { client_id: CLIENT, path: "MEMORY.md", content: "# Memory\n\n- Likes tea\n" },
      ],
    },
    [
      JSON.stringify({ note: "### 09:00\n- Asked the weather: sunny, 18C." }),
      JSON.stringify({ changed: false, memory: "# Memory\n\n- Something else entirely" }),
    ],
  );
  expect(await run()).toMatchObject({ noted: true, memoryChanged: false });
  const memory = db.tables.memory_files?.find((r) => r.path === "MEMORY.md");
  expect(memory?.content).toBe("# Memory\n\n- Likes tea\n");
});

test("a resumed session replaces its own section, and the model sees what it said so far", async () => {
  said(["user", "And tomorrow?"], ["assistant", "Rain again."]);
  const { db, gateway } = world(
    {
      memory_files: [
        {
          client_id: CLIENT,
          path: day,
          content:
            "# day\n\nMy own note.\n\n<!-- session:s1 -->\n### 09:00\n- Asked about rain.\n<!-- /session -->\n",
        },
      ],
      memory_sessions: [{ client_id: CLIENT, session_id: "s1", through_event: 3, day }],
    },
    [
      JSON.stringify({ note: "### 09:00\n- Asked about rain today and tomorrow." }),
      JSON.stringify({ changed: false, memory: "" }),
    ],
  );
  await run(12);
  // Read past the watermark only.
  expect(transcript.calls[0]?.options).toMatchObject({
    afterEventIndex: { sessionId: "s1", index: 3 },
  });
  expect(gateway[0]?.prompt).toContain("Section so far:\n### 09:00\n- Asked about rain.");
  const note = String(db.tables.memory_files?.find((r) => r.path === day)?.content);
  expect(note.match(/session:s1/g)).toHaveLength(1);
  expect(note).toContain("today and tomorrow");
  expect(note).toContain("My own note.");
  expect(db.tables.memory_sessions?.[0]?.through_event).toBe(12);
});

test("nothing new said: no model call, nothing written", async () => {
  said();
  const { db, gateway } = world({}, []);
  expect(await run()).toEqual({ skipped: "nothing new" });
  expect(gateway).toEqual([]);
  expect(db.tables.memory_files ?? []).toEqual([]);
});

// --- Guarding the rewrite (memory-guard.ts) and tidying USER.md -------------------------

const MEMORY = [
  "# Memory",
  "",
  "- Biscuit the dog is allergic to chicken",
  "- Prefers metric units",
  "- Sister Ana lives in Lisbon",
  "- Book club meets first Tuesday",
  "- Allergic to peanuts",
  "",
].join("\n");
const seeded = (content = MEMORY) => ({
  memory_files: [{ client_id: CLIENT, path: "MEMORY.md", content }],
});
const fileOf = (db: ReturnType<typeof world>["db"], path: string) =>
  String(db.tables.memory_files?.find((r) => r.path === path)?.content);

test("a named correction replaces its line", async () => {
  said(["user", "Ana moved to Porto."], ["assistant", "Noted."]);
  const { db } = world(seeded(), [
    JSON.stringify({ note: "### 09:00\n- Said Ana moved to Porto." }),
    JSON.stringify({
      changed: true,
      memory: MEMORY.replace("Sister Ana lives in Lisbon", "Sister Ana lives in Porto"),
      removed: ["- Sister Ana lives in Lisbon"],
    }),
  ]);
  expect(await run()).toMatchObject({ memoryChanged: true });
  expect(fileOf(db, "MEMORY.md")).toContain("Ana lives in Porto");
  expect(fileOf(db, "MEMORY.md")).not.toContain("Lisbon");
});

test("a rewrite that silently drops old lines keeps them, and keeps its additions", async () => {
  said(["user", "I started running."], ["assistant", "Nice."]);
  const { db } = world(seeded(), [
    JSON.stringify({ note: "### 09:00\n- Said they started running." }),
    // A model slip: three facts gone, none named.
    JSON.stringify({
      changed: true,
      memory:
        "# Memory\n\n- Biscuit the dog is allergic to chicken\n- Prefers metric units\n- Started running",
      removed: [],
    }),
  ]);
  expect(await run()).toMatchObject({ memoryChanged: true, linesKept: 3 });
  for (const fact of ["Ana lives in Lisbon", "Book club", "peanuts", "Started running"]) {
    expect(fileOf(db, "MEMORY.md")).toContain(fact);
  }
});

const BLOATED = `# User\n${"- I really do love hiking in the mountains on weekends\n".repeat(120)}- Born 1984-05-03\n`;

test("USER.md nearly full is tidied when no fact is lost", async () => {
  said(["user", "Hi."], ["assistant", "Hi!"]);
  const tidy = "# User\n- Loves hiking in the mountains on weekends\n- Born 1984-05-03";
  const { db, gateway } = world(
    { memory_files: [{ client_id: CLIENT, path: "USER.md", content: BLOATED }] },
    [JSON.stringify({ note: "" }), JSON.stringify({ user: tidy })],
  );
  expect(await run()).toMatchObject({ userTidied: true });
  expect(gateway[1]?.system).toContain(TIDY_SYSTEM);
  expect(fileOf(db, "USER.md")).toBe(`${tidy}\n`);
});

test("a tidy that loses a fact (a date) is refused and USER.md is left alone", async () => {
  said(["user", "Hi."], ["assistant", "Hi!"]);
  const { db } = world(
    { memory_files: [{ client_id: CLIENT, path: "USER.md", content: BLOATED }] },
    [JSON.stringify({ note: "" }), JSON.stringify({ user: "# User\n- Loves hiking" })],
  );
  expect(await run()).not.toHaveProperty("userTidied");
  expect(fileOf(db, "USER.md")).toBe(BLOATED);
});

// --- Routines (routines.ts) -------------------------------------------------------------

const noChange = JSON.stringify({ changed: false, memory: "", removed: [] });

test("a correction to how a task is done becomes a routine", async () => {
  said(["user", "When you book a table, always ask for a booth."], ["assistant", "Will do."]);
  const routine = "# Booking a restaurant\nWhen: they ask to book a table\n\n1. Ask for a booth.";
  const { db, gateway } = world({}, [
    JSON.stringify({ note: '### 09:00\n- Said: "always ask for a booth" when booking.' }),
    noChange,
    JSON.stringify({ action: "create", name: "Booking a Restaurant!", routine }),
  ]);
  expect(await run()).toMatchObject({ routine: "routines/booking-a-restaurant.md" });
  expect(gateway[2]?.system).toContain(ROUTINE_SYSTEM);
  expect(gateway[2]?.prompt).toContain("(none yet)");
  // Their words only: neither the assistant's lines nor the note reach the routine model.
  expect(gateway[2]?.prompt).toContain("When you book a table, always ask for a booth.");
  expect(gateway[2]?.prompt).not.toContain("Will do.");
  expect(gateway[2]?.prompt).not.toContain("### 09:00");
  expect(fileOf(db, "routines/booking-a-restaurant.md")).toBe(`${routine}\n`);
});

test("an update keeps the routine's old steps unless it names what it replaced", async () => {
  said(["user", "Also mention Sam's nut allergy when you book."], ["assistant", "Got it."]);
  const old =
    "# Booking a restaurant\nWhen: they ask to book a table\n\n1. Ask for a booth.\n2. Never before 7 PM.\n3. Two people unless told.";
  const { db, gateway } = world(
    {
      memory_files: [{ client_id: CLIENT, path: "routines/booking-a-restaurant.md", content: old }],
    },
    [
      JSON.stringify({ note: "### 09:00\n- Said to mention Sam's nut allergy when booking." }),
      noChange,
      // Slip: three old steps gone, none named.
      JSON.stringify({
        action: "update",
        name: "routines/booking-a-restaurant.md",
        routine:
          "# Booking a restaurant\nWhen: they ask to book a table\n\n1. Mention Sam's nut allergy.",
      }),
    ],
  );
  expect(await run()).toMatchObject({ routine: "routines/booking-a-restaurant.md" });
  // The routine it had is what the model was shown.
  expect(gateway[2]?.prompt).toContain("2. Never before 7 PM.");
  const now = fileOf(db, "routines/booking-a-restaurant.md");
  for (const step of ["Ask for a booth", "Never before 7 PM", "Two people", "nut allergy"]) {
    expect(now).toContain(step);
  }
});

test("most conversations teach no routine, and nothing is written", async () => {
  said(["user", "What's the weather?"], ["assistant", "Sunny."]);
  const { db } = world({}, [JSON.stringify({ note: "### 09:00\n- Asked the weather." }), noChange]);
  expect(await run()).not.toHaveProperty("routine");
  expect(db.tables.memory_files?.some((r) => String(r.path).startsWith("routines/"))).toBe(false);
});

test("an empty note writes no section and skips the dream", async () => {
  said(["user", "Thanks, bye."], ["assistant", "Bye!"]);
  const { db, gateway } = world({}, [JSON.stringify({ note: "" })]);
  expect(await run()).toMatchObject({ noted: false, memoryChanged: false });
  expect(gateway).toHaveLength(1);
  expect(db.tables.memory_files ?? []).toEqual([]);
  // No note, no lines: there would be no note on the page to delete them with.
  expect(db.tables.conversation_turns ?? []).toEqual([]);
  // The watermark still moves, so the same turns aren't read again.
  expect(db.tables.memory_sessions?.[0]?.through_event).toBe(9);
});
