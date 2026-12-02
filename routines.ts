import { mine, type Owned } from "./profile.ts";
import { rest } from "./supabase.ts";

// Routines: how THIS person likes one kind of task done, learned from their conversations
// — Hermes's "skills", cut down to a voice assistant's errands. A routine is a memory file
// (memory.ts) at `routines/<name>.md`:
//
//   # Booking a restaurant
//   When: they ask to book a table anywhere
//
//   1. Ask for a booth; mention Sam's nut allergy.
//   2. Never before 7 PM on weekdays.
//
// Only the index (name and When line) is in every prompt (context.ts); the whole routine is
// opened with read_memory_file when its kind of task comes up. The after-conversation run
// writes them (workflows/memorize.ts), and they are edited or deleted on the Memory page.

/** Routines a person keeps: each is an index line in every prompt. */
export const MAX_ROUTINES = 12;

export type Routine = { path: string; content: string };

/** Every routine, by name. */
export async function listRoutines(ctx: Owned): Promise<Routine[]> {
  return await rest<Routine[]>(
    ctx,
    `/memory_files?${mine(ctx)}&path=like.${encodeURIComponent("routines/*")}` +
      `&select=path,content&order=path.asc&limit=${MAX_ROUTINES}`,
  );
}

/** A routine's index line: "routines/x.md: Booking a restaurant (they ask to book a table)". */
export function indexLine({ path, content }: Routine): string {
  const lines = content.split("\n").map((l) => l.trim());
  const name = plain(lines.find((l) => l.startsWith("# "))?.slice(2) ?? "") || path.slice(9, -3);
  const when = plain(lines.find((l) => /^when:/i.test(l))?.replace(/^when:\s*/i, "") ?? "");
  return `- ${path}: ${name}${when ? ` (${when})` : ""}`;
}

/** Index text: no Markdown that could open a section of the prompt, and short. */
const INDEX_PART_CHARS = 80;
function plain(text: string): string {
  const flat = text
    .replace(/[#`*_>[\]()<]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > INDEX_PART_CHARS ? `${flat.slice(0, INDEX_PART_CHARS)}…` : flat;
}

/** `routines/<slug>.md` from a name the model gave, or undefined when nothing usable is left. */
export function routinePath(name: string): string | undefined {
  const slug = name
    .toLowerCase()
    .replace(/^routines\//, "")
    .replace(/\.md$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return slug ? `routines/${slug}.md` : undefined;
}
