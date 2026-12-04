import type { FetchRouteHandler } from "@alexkroman1/aai/testing";
import {
  createWorkflowContext,
  stubClientTranscript,
  stubGatewayRoute,
} from "@alexkroman1/aai/testing";
import { installStubClientInbox } from "@alexkroman1/aai/testing/vitest";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { installNoticeWorld, noticesOf } from "../test/helpers/notices.ts";
import { installFakeSupabase, profileRows, stubSupabaseEnv } from "../test/helpers/supabase.ts";
import { appEventFlow, JUDGE_SYSTEM, judge } from "../workflows/app-event.ts";
import { memorizeFlow } from "../workflows/memorize.ts";
import { researchWorkflow } from "../workflows/research.ts";
import { DEFAULT_CONTENT, dailyPath, MAX_DAILY_CHARS, MAX_ROUTINE_CHARS } from "./memory/memory.ts";
import { MAX_ROUTINES } from "./reminders/routines.ts";

// The background runs' less travelled paths. The dream (memorize.ts): a session that isn't
// in the transcript, a profile that can't be read, a day's note that is full or a database
// that fails, a rewrite or routine the guards refuse; every one leaves the user's files as
// they were rather than half-written. Research: a report asked for by text with nobody
// signed in, or no phone saved, is told, not lost. A watched event: the judge is asked with
// what they wanted and the event, and a verdict without words says nothing.

const CLIENT = "u_sam";
const started = new Date("2026-12-01T17:00:00Z").getTime();
const day = dailyPath(new Date(started));

let transcript: ReturnType<typeof stubClientTranscript> | undefined;
beforeEach(() => {
  stubSupabaseEnv({ ASSEMBLYAI_API_KEY: "test-key" });
});
afterEach(() => {
  transcript?.restore();
  transcript = undefined;
  vi.unstubAllEnvs();
});

type Turn = [role: "user" | "assistant", text: string];

function said(turns: Turn[], { sessionId = "s1", timed = true } = {}) {
  transcript = stubClientTranscript({
    sessions: [
      {
        sessionId,
        startedAt: started,
        lastEventIndex: turns.length * 2,
        messages: turns.map(([role, text], i) => ({
          role,
          text,
          at: timed ? started + i * 1000 : 0,
        })),
        tools: [],
      },
    ],
  });
}

/** The fake Supabase behind a scripted model (note, dream, routine, …; then "none"). */
function world(
  seed: Parameters<typeof installFakeSupabase>[0],
  replies: readonly string[],
  first: readonly FetchRouteHandler[] = [],
) {
  const gateway = stubGatewayRoute([...replies, JSON.stringify({ action: "none" })]);
  const db = installFakeSupabase(seed, [...first, (req) => gateway.route(req)]);
  return { db, gateway: gateway.calls };
}

const run = () =>
  memorizeFlow({ clientId: CLIENT, sessionId: "s1", throughEvent: 9 }, createWorkflowContext());
const note = (text: string) => JSON.stringify({ note: text });
const noChange = JSON.stringify({ changed: false, memory: "", removed: [] });
const fileOf = (db: ReturnType<typeof world>["db"], path: string) =>
  db.tables.memory_files?.find((r) => r.path === path && r.client_id === CLIENT)?.content;

describe("the dream, reading the conversation", () => {
  test("a session missing from the transcript is nothing new: no model call", async () => {
    said([["user", "Hello?"]], { sessionId: "someone-else" });
    const { gateway } = world({}, []);
    expect(await run()).toEqual({ skipped: "nothing new" });
    expect(gateway).toEqual([]);
  });

  test("their saved zone dates the note; lines with no time are not kept as lines", async () => {
    said(
      [
        ["user", "Book the vet for 4:15."],
        ["assistant", "Booked."],
      ],
      { timed: false },
    );
    const { db, gateway } = world({ profile: profileRows(CLIENT, { timezone: "Asia/Tokyo" }) }, [
      note("### 02:00\n- Booked the vet for 4:15."),
      noChange,
    ]);
    expect(await run()).toMatchObject({ turns: 2, noted: true });
    expect(gateway[0]?.prompt).toContain("(Asia/Tokyo)");
    expect(gateway[0]?.prompt).toContain("Wednesday, December 2, 2026");
    // The note lands on THEIR day, and no line is saved without its time.
    expect(fileOf(db, dailyPath(new Date(started), "Asia/Tokyo"))).toContain("Booked the vet");
    expect(db.tables.conversation_turns ?? []).toEqual([]);
  });

  test("a profile that can't be read still writes the note, in the server's zone", async () => {
    said([["user", "Remind me Biscuit hates baths."]]);
    const down: FetchRouteHandler = (req) =>
      req.pathname.endsWith("/profile") ? { status: 500, body: { message: "down" } } : undefined;
    const { db } = world({}, [note("- Biscuit hates baths."), noChange], [down]);
    expect(await run()).toMatchObject({ noted: true });
    expect(fileOf(db, day)).toContain("Biscuit hates baths");
  });
});

describe("the dream, writing the note", () => {
  test("a full day's note keeps what it has; the watermark still moves and the dream still runs", async () => {
    said([["user", "Sam's birthday is May 3."]]);
    const full = `# day\n${"x".repeat(MAX_DAILY_CHARS)}\n`;
    const { db, gateway } = world(
      { memory_files: [{ client_id: CLIENT, path: day, content: full }] },
      [
        note("- Said Sam's birthday is May 3."),
        JSON.stringify({ changed: true, memory: "# Memory\n\n- Sam's birthday is May 3" }),
      ],
    );
    expect(await run()).toMatchObject({ noted: true, memoryChanged: true });
    expect(fileOf(db, day)).toBe(full);
    expect(gateway[1]?.prompt).toContain("Said Sam's birthday is May 3.");
    expect(db.tables.memory_sessions?.[0]).toMatchObject({ client_id: CLIENT, through_event: 9 });
  });

  test("a database that fails the note write fails the step, and moves no watermark", async () => {
    said([["user", "Hi."]]);
    const failWrites: FetchRouteHandler = (req) =>
      req.method === "POST" && req.pathname.endsWith("/memory_files")
        ? { status: 500, body: { message: "down" } }
        : undefined;
    const { db } = world({}, [note("- Said hi.")], [failWrites]);
    await expect(run()).rejects.toThrow();
    expect(db.tables.memory_sessions ?? []).toEqual([]);
  });
});

describe("the dream, guarding MEMORY.md and routines", () => {
  const MEMORY = "# Memory\n\n- Likes tea\n- Sister Ana in Lisbon\n- Book club on Tuesdays\n";

  test("a rewrite that only drops lines, silently, changes nothing and counts what it kept", async () => {
    said([["user", "Hi."]]);
    const { db } = world(
      { memory_files: [{ client_id: CLIENT, path: "MEMORY.md", content: MEMORY }] },
      [note("- Said hi."), JSON.stringify({ changed: true, memory: "# Memory\n", removed: [] })],
    );
    expect(await run()).toMatchObject({ memoryChanged: false, linesKept: 3 });
    expect(fileOf(db, "MEMORY.md")).toBe(MEMORY);
  });

  test("a conversation where they said nothing teaches no routine, and asks no model", async () => {
    said([["assistant", "Your timer is done."]]);
    const { gateway } = world({}, [note("- The timer went off."), noChange]);
    expect(await run()).not.toHaveProperty("routine");
    expect(gateway).toHaveLength(2);
  });

  const booking = "# Booking a restaurant\nWhen: they book a table\n\n1. Ask for a booth.";
  const asked = (routine: object, seed: Parameters<typeof installFakeSupabase>[0] = {}) => {
    said([["user", "Always ask for a booth when you book."]]);
    return world(seed, [note("- Booth when booking."), noChange, JSON.stringify(routine)]);
  };
  const routinesOf = (db: ReturnType<typeof world>["db"]) =>
    (db.tables.memory_files ?? []).filter((r) => String(r.path).startsWith("routines/"));

  test("a routine with no title, or no usable name, is not written", async () => {
    for (const reply of [
      { action: "create", name: "booking", routine: "1. Ask for a booth." },
      { action: "create", name: "!!!", routine: booking },
    ]) {
      const { db } = asked(reply);
      expect(await run()).not.toHaveProperty("routine");
      expect(routinesOf(db)).toEqual([]);
    }
  });

  test("a new routine past the limit, or one too long, is not written", async () => {
    const many = Array.from({ length: MAX_ROUTINES }, (_, i) => ({
      client_id: CLIENT,
      path: `routines/r${i}.md`,
      content: `# R${i}\n`,
    }));
    const full = asked(
      { action: "create", name: "booking", routine: booking },
      { memory_files: many },
    );
    expect(await run()).not.toHaveProperty("routine");
    expect(routinesOf(full.db)).toHaveLength(MAX_ROUTINES);

    const long = `${booking}\n${"2. More detail. ".repeat(MAX_ROUTINE_CHARS / 10)}`;
    const big = asked({ action: "create", name: "booking", routine: long });
    expect(await run()).not.toHaveProperty("routine");
    expect(routinesOf(big.db)).toEqual([]);
  });

  test("an update that changes nothing writes nothing", async () => {
    const seed = {
      memory_files: [{ client_id: CLIENT, path: "routines/booking.md", content: `${booking}\n` }],
    };
    const { db } = asked({ action: "update", name: "booking", routine: booking }, seed);
    expect(await run()).not.toHaveProperty("routine");
    expect(db.requests().filter((r) => r.startsWith("POST /memory_files"))).toHaveLength(1);
  });
});

describe("research delivered by text", () => {
  const brief = { brief: "Heat pumps for an old house.", criteria: ["cost"] };
  const source = { url: "https://example.com/a", title: "A" };
  const stages = {
    writeBrief: brief,
    planAngles: ["cost"],
    investigate: { angle: "cost", findings: "Rebates help [1].", sources: [source] },
    findGaps: [],
    writeReport: { report: "Rebates help [1].", summary: "Rebates make them affordable." },
  };

  test("asked for by text with nobody signed in: not texted, and nothing announced", async () => {
    const inbox = installStubClientInbox();
    const ctx = createWorkflowContext({ results: stages });
    expect(await researchWorkflow.run({ topic: "heat pumps", text: true }, ctx)).toMatchObject({
      texted: { sent: false, why: "nobody is signed in to text." },
      announced: false,
    });
    expect(inbox.calls).toEqual([]);
  });

  test("with no phone saved, they're told why the report wasn't texted", async () => {
    const { db, speech } = installNoticeWorld();
    vi.stubEnv("TEXTBELT_KEY", "tb-test");
    const { net } = db;
    const ctx = createWorkflowContext({ runId: "wrun_8", results: stages });
    await researchWorkflow.run({ topic: "heat pumps", clientId: "kitchen", text: true }, ctx);
    expect(net.to("GET supabase.test")[0]?.searchParams.get("client_id")).toBe("eq.kitchen");
    expect(noticesOf(db)).toEqual([
      expect.objectContaining({
        client_id: "kitchen",
        id: "wrun_8:announce#0",
        event: "research",
        text:
          "Your research on heat pumps is ready. Rebates make them affordable. " +
          "I couldn't text you the full report: you haven't saved a phone number yet.",
      }),
    ]);
    expect(speech.calls).toEqual([]);
  });
});

describe("a watched app's event", () => {
  const input = {
    clientId: "kitchen",
    instruction: "an email from Sam",
    app: "gmail",
    trigger: "GMAIL_NEW_GMAIL_MESSAGE",
    event: '{"from":"Sam","subject":"Dinner"}',
  };

  test("the judge is asked with what they wanted and the event, under its own rules", async () => {
    // No NOTIFICATIONS.md written: the prompt is the request and the event, nothing more.
    const { gateway: calls } = world({}, ['{"tell":true,"say":"Sam emailed about dinner."}']);
    expect(await judge(input)).toEqual({ tell: true, say: "Sam emailed about dinner." });
    expect(calls[0]?.system).toContain(JUDGE_SYSTEM);
    expect(calls[0]?.prompt).toBe(
      'They asked: an email from Sam\n\nEvent from gmail (GMAIL_NEW_GMAIL_MESSAGE):\n{"from":"Sam","subject":"Dinner"}',
    );
  });

  test("their notification preferences go to the judge, once they've written any", async () => {
    const prefs =
      "# Notifications\n\n## Never tell me about\n\n- Newsletters\n\n## How\n\n- One line\n";
    const { gateway: calls } = world(
      { memory_files: [{ client_id: "kitchen", path: "NOTIFICATIONS.md", content: prefs }] },
      ['{"tell":false,"say":""}'],
    );
    expect(await judge(input)).toEqual({ tell: false, say: "" });
    expect(calls[0]?.prompt).toContain(
      `Their notification preferences (NOTIFICATIONS.md):\n${prefs.trim()}`,
    );
  });

  test("a preferences file that is only its headings says nothing to the judge", async () => {
    const { gateway: calls } = world(
      {
        memory_files: [
          {
            client_id: "kitchen",
            path: "NOTIFICATIONS.md",
            content: DEFAULT_CONTENT["NOTIFICATIONS.md"],
          },
        ],
      },
      ['{"tell":true,"say":"Sam emailed."}'],
    );
    await judge(input);
    expect(calls[0]?.prompt).not.toContain("NOTIFICATIONS.md");
  });

  test("a verdict to tell with nothing to say, or garbled, says nothing", async () => {
    world({}, ['{"tell":true,"say":"   "}', '{"tell":"yes","say":42}']);
    const inbox = installStubClientInbox();
    expect(await appEventFlow(input, createWorkflowContext())).toEqual({ told: false });
    expect(await appEventFlow(input, createWorkflowContext())).toEqual({ told: false });
    expect(inbox.calls).toEqual([]);
  });
});
