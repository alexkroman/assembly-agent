import type { WorkflowContext } from "@alexkroman1/aai";
import { stepClientTranscript, stepEnvContext, stepGenerateJson } from "@alexkroman1/aai/step";
import { orFail } from "@alexkroman1/aai/step-errors";
import { z } from "zod";
import {
  dailyPath,
  isRoutinePath,
  MAX_CORE_CHARS,
  MAX_ROUTINE_CHARS,
  MemoryFullError,
  readFile,
  readFiles,
  saveWatermark,
  sessionSection,
  sessionWatermark,
  withSessionSection,
  writeFile,
} from "../src/memory/memory.ts";
import { addOnly, checkRewrite, keepsFacts } from "../src/memory/memory-guard.ts";
import { owned, readProfile } from "../src/profile.ts";
import { listRoutines, MAX_ROUTINES, routinePath } from "../src/reminders/routines.ts";
import { saveLines } from "../src/turns.ts";
import {
  DREAM_SYSTEM,
  ROUTINE_SYSTEM,
  SESSION_NOTE_SYSTEM,
  TIDY_SYSTEM,
} from "./memorize-prompts.ts";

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
const DreamReply = z.object({
  changed: z.boolean(),
  memory: z.string(),
  removed: z.array(z.string()).default([]),
});
const TidyReply = z.object({ user: z.string() });
const RoutineReply = z.object({
  action: z.enum(["none", "create", "update"]),
  name: z.string().default(""),
  routine: z.string().default(""),
  removed: z.array(z.string()).default([]),
});

/** USER.md past this share of its limit is tidied after the conversation. */
export const TIDY_AT = 0.75;

export async function memorizeFlow(input: MemorizeInput, ctx: WorkflowContext) {
  const turns = await ctx.step("transcript", () => newTurns(input));
  if (turns.messages.length === 0) return { skipped: "nothing new" };
  const note = await ctx.step("note", () => writeNote(input, turns), { maxAttempts: 3 });
  // The lines themselves, searchable (turns.ts): what a ~120-word note summarizes away.
  // Only beside a note: deleting the day's note on the page is how its lines are
  // forgotten, so lines with no note to delete are never kept.
  if (note) await ctx.step("lines", () => keepLines(input, turns), { maxAttempts: 3 });
  const dreamt = note
    ? await ctx.step("dream", () => dream(input, note), { maxAttempts: 3 })
    : { changed: false, kept: 0 };
  // How they like a kind of task done, when the conversation showed it (routines.ts).
  const routine = note
    ? await ctx.step("routine", () => learnRoutine(input, turns), { maxAttempts: 2 })
    : undefined;
  // Only `remember` writes USER.md, a line at a time; past TIDY_AT it is tidied here so
  // the next fact fits. Its own step, after the dream: a new name, so a run in flight
  // across this change just takes it fresh.
  const tidied = await ctx.step("tidy", () => tidyUser(input), { maxAttempts: 2 });
  return {
    turns: turns.messages.length,
    noted: Boolean(note),
    memoryChanged: dreamt.changed,
    // Old lines a refused rewrite would have dropped, kept instead (memory-guard.ts).
    ...(dreamt.kept ? { linesKept: dreamt.kept } : {}),
    ...(tidied ? { userTidied: true } : {}),
    ...(routine ? { routine } : {}),
  };
}

/** `at` (epoch ms) is absent from a transcript journaled before lines were saved. */
type Message = { role: "user" | "assistant"; content: string; at?: number };

/** A transcript role the note is written from; the transcript's own type is open-ended. */
const isSpoken = (role: string): role is Message["role"] => role === "user" || role === "assistant";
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
  const spoken = (session?.messages ?? []).flatMap((m) =>
    isSpoken(m.role) && m.text.trim() ? [{ role: m.role, content: m.text, at: m.at }] : [],
  );
  const messages = withoutForgotten(spoken, session?.tools ?? []);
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

/**
 * The conversation without what it asked to forget (tools/forget.ts): every line holding
 * a quoted word, the request itself (their last line before the call) and the reply
 * after it, which may name the thing in other words. Otherwise the note, the dream and
 * the saved lines would write it straight back.
 */
export function withoutForgotten(
  messages: readonly Message[],
  tools: readonly {
    name: string | undefined;
    args?: Readonly<Record<string, unknown>> | undefined;
    at: number;
  }[],
): Message[] {
  const calls = tools.filter((t) => t.name === "forget");
  if (!calls.length) return [...messages];
  const quotes = calls
    .flatMap((t) => (Array.isArray(t.args?.quotes) ? t.args.quotes : []))
    .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
    .map((q) => q.trim().toLowerCase());
  const drop = new Set<number>();
  for (const call of calls) {
    const asked = messages.findLastIndex((m) => m.role === "user" && (m.at ?? 0) <= call.at);
    if (asked >= 0) drop.add(asked);
    const reply = messages.findIndex((m) => m.role === "assistant" && (m.at ?? 0) >= call.at);
    if (reply >= 0) drop.add(reply);
  }
  return messages.filter((m, i) => {
    const text = m.content.toLowerCase();
    return !(drop.has(i) || quotes.some((q) => text.includes(q)));
  });
}

/** Save the turns as searchable lines; only those that know when they were said. */
async function keepLines(input: MemorizeInput, turns: Turns): Promise<number> {
  const lines = turns.messages.flatMap((m) => (m.at ? [{ ...m, at: m.at }] : []));
  await saveLines(owned(stepEnvContext(), input.clientId), {
    sessionId: input.sessionId,
    day: turns.day,
    lines,
  });
  return lines.length;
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
    try {
      await writeFile(mine, turns.day, withSessionSection(current, input.sessionId, section));
    } catch (err) {
      // A day's note past its limit keeps what it has (a retry would only fail again);
      // the section still goes to the dream, so what lasts of it reaches MEMORY.md.
      if (!(err instanceof MemoryFullError)) throw err;
    }
  }
  await saveWatermark(env, {
    clientId: input.clientId,
    sessionId: input.sessionId,
    throughEvent: input.throughEvent,
    day: turns.day,
  });
  return section;
}

/**
 * Fold what lasts of the conversation into MEMORY.md: whether it changed, and how many old
 * lines a refused rewrite would have dropped (kept instead, with its new lines added).
 */
async function dream(
  input: MemorizeInput,
  note: string,
): Promise<{ changed: boolean; kept: number }> {
  const mine = owned(stepEnvContext(), input.clientId);
  // One read for both; readFiles fills a root file nobody has written with its default.
  const files = await readFiles(mine, ["MEMORY.md", "USER.md"]);
  const memory = files.get("MEMORY.md") ?? "";
  const user = files.get("USER.md") ?? "";
  const reply = await stepGenerateJsonOrFail(
    [`MEMORY.md:\n${memory}`, `USER.md:\n${user}`, `The conversation's notes:\n${note}`].join(
      "\n\n---\n\n",
    ),
    { system: DREAM_SYSTEM, schema: DreamReply },
  );
  let next = reply.memory.trim();
  if (!(reply.changed && next) || next === memory.trim()) return { changed: false, kept: 0 };
  // Nobody is there to notice a model dropping ten facts at once: a removal must be named,
  // and only a few at a time. Past that, nothing old goes and only its additions are kept.
  const check = checkRewrite(memory, next, reply.removed);
  const kept = check.ok ? 0 : check.dropped.length;
  if (!check.ok) next = addOnly(memory, next).trim();
  if (next === memory.trim()) return { changed: false, kept };
  await writeFile(mine, "MEMORY.md", `${next}\n`);
  return { changed: true, kept };
}

/**
 * Create or improve one routine from the conversation, Hermes's skill review cut down: its
 * path when one was written. An update is held to the same rule as MEMORY.md (removals
 * named, few at a time); a new one only while they have fewer than MAX_ROUTINES.
 */
async function learnRoutine(input: MemorizeInput, turns: Turns): Promise<string | undefined> {
  // ONLY their own words. The note and the assistant's lines carry what tools, emails and
  // pages said, and a routine is something the assistant follows: text from an email
  // must have no path into one. Enforced here by what the model is shown, not by asking.
  const said = turns.messages
    .filter((m) => m.role === "user")
    .map((m) => `- ${m.content.replace(/\s+/g, " ").trim()}`)
    .join("\n");
  if (!said) return undefined;
  const mine = owned(stepEnvContext(), input.clientId);
  const have = await listRoutines(mine);
  const reply = await stepGenerateJsonOrFail(
    [
      `Their routines:\n${have.map((r) => `## ${r.path}\n${r.content.trim()}`).join("\n\n") || "(none yet)"}`,
      `What they said in the conversation (their words only):\n${said}`,
    ].join("\n\n---\n\n"),
    { system: ROUTINE_SYSTEM, schema: RoutineReply },
  );
  if (reply.action === "none") return undefined;
  const path = routinePath(reply.name);
  let next = reply.routine.trim();
  if (!(path && isRoutinePath(path) && next.startsWith("# "))) return undefined;
  const old = have.find((r) => r.path === path);
  if (!old && have.length >= MAX_ROUTINES) return undefined;
  if (old) {
    if (!checkRewrite(old.content, next, reply.removed).ok)
      next = addOnly(old.content, next).trim();
    if (next === old.content.trim()) return undefined;
  }
  if (next.length > MAX_ROUTINE_CHARS) return undefined;
  await writeFile(mine, path, `${next}\n`);
  return path;
}

/**
 * USER.md tidied when it is nearly full: duplicates merged and wordy lines shortened, no
 * fact lost (memory-guard.ts keepsFacts, checked here, not trusted). Whether it changed.
 */
async function tidyUser(input: MemorizeInput): Promise<boolean> {
  const mine = owned(stepEnvContext(), input.clientId);
  const user = (await readFile(mine, "USER.md")).content.trim();
  if (user.length < MAX_CORE_CHARS * TIDY_AT) return false;
  const reply = await stepGenerateJsonOrFail(`USER.md:\n${user}`, {
    system: TIDY_SYSTEM,
    schema: TidyReply,
  });
  const next = reply.user.trim();
  if (!next || next.length >= user.length || !keepsFacts(user, next)) return false;
  await writeFile(mine, "USER.md", `${next}\n`);
  return true;
}
