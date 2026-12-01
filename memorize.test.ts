import {
  createWorkflowContext,
  stubClientTranscript,
  stubGatewayRoute,
} from "@alexkroman1/aai/testing";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DEFAULT_CONTENT } from "./memory.ts";
import { installFakeSupabase, SUPABASE_ENV } from "./test-supabase.ts";
import { memorizeFlow } from "./workflows/memorize.ts";
import { DREAM_SYSTEM, SESSION_NOTE_SYSTEM } from "./workflows/memorize-prompts.ts";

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

/** The fake Supabase with a scripted model in front of it; returns both. */
function world(seed: Parameters<typeof installFakeSupabase>[0], replies: readonly string[]) {
  const gateway = stubGatewayRoute(replies.length ? replies : ["{}"]);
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

test("an empty note writes no section and skips the dream", async () => {
  said(["user", "Thanks, bye."], ["assistant", "Bye!"]);
  const { db, gateway } = world({}, [JSON.stringify({ note: "" })]);
  expect(await run()).toMatchObject({ noted: false, memoryChanged: false });
  expect(gateway).toHaveLength(1);
  expect(db.tables.memory_files ?? []).toEqual([]);
  // The watermark still moves, so the same turns aren't read again.
  expect(db.tables.memory_sessions?.[0]?.through_event).toBe(9);
});
