import type { WorkflowContext } from "@alexkroman1/aai";
import { stepClientTranscript, stepEnvContext, stepGenerateJson } from "@alexkroman1/aai/step";
import { orFail } from "@alexkroman1/aai/step-errors";
import { z } from "zod";
import {
  dailyPath,
  readFile,
  readFiles,
  saveWatermark,
  sessionSection,
  sessionWatermark,
  withSessionSection,
  writeFile,
} from "../memory.ts";
import { owned, readProfile } from "../profile.ts";
import { DREAM_SYSTEM, SESSION_NOTE_SYSTEM } from "./memorize-prompts.ts";

const stepGenerateJsonOrFail = orFail(stepGenerateJson);

// The "dream": what happens after every conversation (agent.ts onSessionEnd). Nobody has
// to say "remember"; this is the path a passing "Biscuit can't do chicken" takes into
// every later conversation (memory.ts has the file layout).
//
//   transcript  1 step   the turns since this session's watermark
//   note        1 step   one model call: this conversation's section of today's note
//   dream       1 step   one model call: fold what lasts into MEMORY.md
//
// Idempotent per (session, watermark): the start is deduped on both, a session's section
// of its note is replaced rather than appended, and MEMORY.md is rewritten whole.

export type MemorizeInput = { clientId: string; sessionId: string; throughEvent: number };

const NoteReply = z.object({ note: z.string() });
const DreamReply = z.object({ changed: z.boolean(), memory: z.string() });

export async function memorizeFlow(input: MemorizeInput, ctx: WorkflowContext) {
  const turns = await ctx.step("transcript", () => newTurns(input));
  if (turns.messages.length === 0) return { skipped: "nothing new" };
  const note = await ctx.step("note", () => writeNote(input, turns), { maxAttempts: 3 });
  const dreamt = note
    ? await ctx.step("dream", () => dream(input, note), { maxAttempts: 3 })
    : false;
  return { turns: turns.messages.length, noted: Boolean(note), memoryChanged: dreamt };
}

type Message = { role: "user" | "assistant"; content: string };
/** A session's turns past its watermark, and the note section an earlier run wrote. */
type Turns = {
  startedAt: string;
  day: string;
  messages: Message[];
  soFar?: string;
  /** Their zone, for the note's local start time. */
  tz?: string;
};

async function newTurns({ clientId, sessionId }: MemorizeInput): Promise<Turns> {
  const env = stepEnvContext();
  const held = await sessionWatermark(env, clientId, sessionId);
  const { sessions } = await stepClientTranscript(clientId, {
    ...(held ? { afterEventIndex: { sessionId, index: held.through_event } } : {}),
  });
  const session = sessions.find((s) => s.sessionId === sessionId);
  const startedAt = new Date(session?.startedAt ?? Date.now());
  // A resumed session stays in the note of the day it started.
  const tz = (await readProfile(owned(env, clientId)).catch(() => undefined))?.timezone;
  const day = held?.day ?? dailyPath(startedAt, tz);
  const messages = (session?.messages ?? [])
    .filter((m) => (m.role === "user" || m.role === "assistant") && m.text.trim())
    .map((m) => ({ role: m.role as Message["role"], content: m.text }));
  const note = held ? (await readFile(owned(env, clientId), day))?.content : undefined;
  const soFar = note ? sessionSection(note, sessionId) : undefined;
  return {
    startedAt: startedAt.toISOString(),
    day,
    messages,
    ...(soFar ? { soFar } : {}),
    ...(tz ? { tz } : {}),
  };
}

/** This conversation's section of its day's note, saved; the section, or "" for nothing. */
async function writeNote(input: MemorizeInput, turns: Turns): Promise<string> {
  const env = stepEnvContext();
  const mine = owned(env, input.clientId);
  const transcript = turns.messages
    .map((m) => `${m.role === "user" ? "Them" : "Assistant"}: ${m.content}`)
    .join("\n");
  const soFar = turns.soFar ? `Section so far:\n${turns.soFar}\n\nThen:\n` : "";
  // Local time, zone named: times said in the conversation ("at 4:15") are local.
  const zone = turns.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const local = new Date(turns.startedAt).toLocaleString("en-US", {
    timeZone: zone,
    dateStyle: "full",
    timeStyle: "short",
  });
  const { note } = await stepGenerateJsonOrFail(
    `Started: ${local} (${zone})\n\n${soFar}${transcript}`,
    {
      system: SESSION_NOTE_SYSTEM,
      schema: NoteReply,
    },
  );
  const section = note.trim().slice(0, 2000);
  if (section) {
    const current = (await readFile(mine, turns.day))?.content ?? `# ${turns.day.slice(7, 17)}\n`;
    await writeFile(mine, turns.day, withSessionSection(current, input.sessionId, section));
  }
  await saveWatermark(env, {
    clientId: input.clientId,
    sessionId: input.sessionId,
    throughEvent: input.throughEvent,
    day: turns.day,
  });
  return section;
}

/** Fold what lasts of the conversation into MEMORY.md; whether it changed. */
async function dream(input: MemorizeInput, note: string): Promise<boolean> {
  const mine = owned(stepEnvContext(), input.clientId);
  const files = await readFiles(mine, ["MEMORY.md", "USER.md"]);
  const memory = files.get("MEMORY.md") ?? "";
  const reply = await stepGenerateJsonOrFail(
    [
      `MEMORY.md:\n${memory}`,
      `USER.md:\n${files.get("USER.md") ?? ""}`,
      `The conversation's notes:\n${note}`,
    ].join("\n\n---\n\n"),
    { system: DREAM_SYSTEM, schema: DreamReply },
  );
  const next = reply.memory.trim();
  if (!(reply.changed && next) || next === memory.trim()) return false;
  await writeFile(mine, "MEMORY.md", `${next}\n`);
  return true;
}
