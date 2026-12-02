import type { ClientTranscriptMessage, ClientTranscriptSession } from "@alexkroman1/aai/step";
import { createRouteContext } from "@alexkroman1/aai/testing";
import { describe, expect, test, vi } from "vitest";
import { FILE_PURPOSE, MAX_ROUTINE_CHARS } from "./memory.ts";
import { MAX_LISTED_SESSIONS } from "./routes.ts";
import { refusal, request, routeAt } from "./test-routes.ts";
import { installFakeSupabase, SUPABASE_ENV } from "./test-supabase.ts";

// The Memory page's routes (memory.ts files, read and edited) and the session list behind
// "continue a conversation": every read and write is the signed-in user's own (another
// user's file at the same path is a 404, never theirs), only memory paths are reachable,
// a file's limit refuses rather than cuts, and deleting a day's note forgets that day's
// searchable lines with it.

const ctx = createRouteContext({ env: SUPABASE_ENV });
const DAY = "memory/2026-11-20.md";

const file = (client_id: string, path: string, content: string) => ({
  client_id,
  path,
  content,
  updated_at: "2026-11-20T19:00:00Z",
});
const seed = () => ({
  memory_files: [
    file("u_me", "USER.md", "Sam, allergic to nuts."),
    file("u_me", DAY, "Booked Luigi's."),
    file("u_other", "routines/booking.md", "# Kim's booking"),
    file("u_other", "memory/2026-11-21.md", "Kim's day."),
  ],
  conversation_turns: [
    { client_id: "u_me", day: DAY, text: "Book Luigi's" },
    { client_id: "u_me", day: "memory/2026-11-19.md", text: "Earlier" },
    { client_id: "u_other", day: DAY, text: "Kim, same day" },
  ],
});

const call = (key: string, init: Parameters<typeof request>[1]) =>
  routeAt(key)(request(key, init), ctx);

describe("GET /memory", () => {
  test("lists the user's own files with what each root file is for", async () => {
    installFakeSupabase(seed());
    const out = await call("GET /memory", { clientId: "u_me" });
    expect(out).toMatchObject({ purposes: FILE_PURPOSE });
    const paths = (out as { files: { path: string }[] }).files.map((f) => f.path);
    expect(paths).toEqual(["SOUL.md", "IDENTITY.md", "USER.md", "MEMORY.md", DAY]);
  });
});

describe("GET /memory/file", () => {
  test("answers the user's own file", async () => {
    installFakeSupabase(seed());
    const out = await call("GET /memory/file", { clientId: "u_me", query: { path: " USER.md " } });
    expect(out).toMatchObject({ path: "USER.md", content: "Sam, allergic to nuts." });
  });

  test("another user's file at the same path is a 404", async () => {
    installFakeSupabase(seed());
    const read = (path: string) => call("GET /memory/file", { clientId: "u_me", query: { path } });
    expect(await refusal(read("memory/2026-11-21.md"))).toEqual({
      status: 404,
      error: "no such file",
    });
    expect((await refusal(read("routines/booking.md"))).status).toBe(404);
  });

  test("a path that isn't a memory file is a 400 and reads nothing", async () => {
    const db = installFakeSupabase(seed());
    const queries: Record<string, string>[] = [{ path: "../secrets" }, { path: "profile" }, {}];
    for (const query of queries) {
      expect(await refusal(call("GET /memory/file", { clientId: "u_me", query }))).toEqual({
        status: 400,
        error: "not a memory file",
      });
    }
    expect(db.requests()).toEqual([]);
  });
});

describe("PUT /memory/file", () => {
  const put = (body: unknown) => call("PUT /memory/file", { clientId: "u_me", body });

  test("saves under the user's own id, leaving another's file at that path alone", async () => {
    const db = installFakeSupabase(seed());
    expect(
      await put({ path: "routines/booking.md", content: "# Booking\nAsk for a booth." }),
    ).toEqual({ saved: true });
    const rows = (db.tables.memory_files ?? []).filter((r) => r.path === "routines/booking.md");
    expect(rows.map((r) => [r.client_id, r.content])).toEqual([
      ["u_other", "# Kim's booking"],
      ["u_me", "# Booking\nAsk for a booth."],
    ]);
  });

  test("past the file's own limit is a 400 that names it, and saves nothing", async () => {
    const db = installFakeSupabase(seed());
    const out = await refusal(
      put({ path: "routines/booking.md", content: "x".repeat(MAX_ROUTINE_CHARS + 1) }),
    );
    expect(out).toEqual({
      status: 400,
      error: `routines/booking.md is limited to ${MAX_ROUTINE_CHARS} characters`,
    });
    expect(db.requests()).toEqual([]);
  });

  test("only memory paths are writable", async () => {
    const db = installFakeSupabase(seed());
    expect((await refusal(put({ path: "notes.txt", content: "hi" }))).status).toBe(400);
    expect((await refusal(put({ path: "USER.md" }))).status).toBe(400);
    expect(db.requests()).toEqual([]);
  });
});

describe("DELETE /memory/file", () => {
  const del = (clientId: string, path: string) =>
    call("DELETE /memory/file", { clientId, query: { path } });

  test("a day's note goes with its searchable lines, the user's own only", async () => {
    const db = installFakeSupabase(seed());
    expect(await del("u_me", DAY)).toEqual({ deleted: true });
    expect(db.tables.memory_files?.map((r) => `${r.client_id} ${r.path}`)).toEqual([
      "u_me USER.md",
      "u_other routines/booking.md",
      "u_other memory/2026-11-21.md",
    ]);
    expect(db.tables.conversation_turns?.map((r) => `${r.client_id} ${r.day}`)).toEqual([
      "u_me memory/2026-11-19.md",
      `u_other ${DAY}`,
    ]);
  });

  test("a root file goes back to its default and leaves the lines alone", async () => {
    const db = installFakeSupabase(seed());
    expect(await del("u_me", "USER.md")).toEqual({ deleted: true });
    expect(db.tables.conversation_turns).toHaveLength(3);
    expect(db.requests()).toEqual(["DELETE /memory_files?client_id=eq.u_me&path=eq.USER.md"]);
  });

  test("deleting another user's path removes nothing of theirs", async () => {
    const db = installFakeSupabase(seed());
    await del("u_me", "memory/2026-11-21.md");
    expect(db.tables.memory_files).toHaveLength(4);
  });

  test("a path that isn't a memory file is a 400 and deletes nothing", async () => {
    const db = installFakeSupabase(seed());
    expect((await refusal(del("u_me", "profile"))).status).toBe(400);
    expect(db.requests()).toEqual([]);
  });
});

describe("GET /sessions", () => {
  const message = (role: "user" | "assistant", text: string): ClientTranscriptMessage => ({
    role,
    text,
    at: 0,
  });
  const session = (
    sessionId: string,
    startedAt: string,
    messages: ClientTranscriptMessage[],
  ): ClientTranscriptSession => ({
    sessionId,
    startedAt: Date.parse(startedAt),
    lastEventIndex: messages.length - 1,
    messages,
    tools: [],
  });

  test("the user's own conversations, newest first, each previewed by its first line", async () => {
    const clientTranscript = vi.fn(async (clientId: string) => ({
      sessions:
        clientId === "u_me"
          ? [
              session("s-old", "2026-11-19T10:00:00Z", [
                message("assistant", "Hi there"),
                message("user", "  "),
                message("user", "Book Luigi's for four"),
                message("user", "At seven"),
              ]),
              session("s-silent", "2026-11-21T10:00:00Z", [message("assistant", "Hello?")]),
              session("s-new", "2026-11-20T10:00:00Z", [message("user", "y".repeat(200))]),
            ]
          : [session("s-theirs", "2026-11-22T10:00:00Z", [message("user", "Kim's")])],
    }));
    const ctx = createRouteContext({ clientTranscript });
    const out = await routeAt("GET /sessions")(request("GET /sessions", { clientId: "u_me" }), ctx);
    expect(clientTranscript).toHaveBeenCalledTimes(1);
    expect(clientTranscript.mock.calls[0]?.[0]).toBe("u_me");
    expect(out).toEqual({
      sessions: [
        {
          sessionId: "s-new",
          startedAt: Date.parse("2026-11-20T10:00:00Z"),
          preview: "y".repeat(120),
          turns: 1,
        },
        {
          sessionId: "s-old",
          startedAt: Date.parse("2026-11-19T10:00:00Z"),
          preview: "Book Luigi's for four",
          turns: 2,
        },
      ],
    });
  });

  test(`at most ${MAX_LISTED_SESSIONS} are listed, the newest`, async () => {
    const many = Array.from({ length: MAX_LISTED_SESSIONS + 5 }, (_, i) =>
      session(`s-${i}`, new Date(Date.UTC(2026, 0, 1 + i)).toISOString(), [message("user", "hi")]),
    );
    const ctx = createRouteContext({ clientTranscript: async () => ({ sessions: many }) });
    const out = await routeAt("GET /sessions")(request("GET /sessions", { clientId: "u_me" }), ctx);
    const ids = (out as { sessions: { sessionId: string }[] }).sessions.map((s) => s.sessionId);
    expect(ids).toHaveLength(MAX_LISTED_SESSIONS);
    expect(ids[0]).toBe(`s-${MAX_LISTED_SESSIONS + 4}`);
    expect(ids).not.toContain("s-0");
  });
});
