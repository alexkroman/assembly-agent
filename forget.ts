import {
  deleteFile,
  hasSubstance,
  isCoreFile,
  isDailyPath,
  isRoutinePath,
  writeFile,
} from "./memory.ts";
import { mine, type Owned } from "./profile.ts";
import { rest } from "./supabase.ts";
import { deleteDayLines } from "./turns.ts";

// "Forget that I'm seeing Dr. Patel." Forgetting is cleanup everywhere a thing is kept,
// not one edited line: every memory file (the root files, every daily note, every
// routine) and the saved lines of past conversations (turns.ts), matched on the words the
// model quotes from what memory holds. What is removed is never echoed back or kept
// anywhere, not even as a list of what was forgotten; the after-conversation run leaves
// this conversation's own mention of it out too (workflows/memorize.ts).
//
// A file is edited, never cleared: a line holding a quote goes, the rest stays. A root
// file keeps its top heading; a daily note or routine with nothing left is deleted, and
// so is a routine whose very name holds a quote, since all of it is about that thing. A
// deleted note takes its day's conversation lines with it, as on the Memory page: lines
// are kept only beside a note.

/** What forgetting changed, in counts only: never the forgotten text. */
export type Forgotten = {
  /** Files edited, kept with the rest of what they say. */
  edited: number;
  /** Daily notes and routines deleted, nothing worth keeping left in them. */
  deleted: number;
  /** Lines removed across every file. */
  lines: number;
  /** Lines of past conversations removed. */
  said: number;
};

const has = (line: string, quotes: readonly string[]) => {
  const lower = line.toLowerCase();
  return quotes.some((q) => lower.includes(q));
};

/** `content` without its lines that hold a quote; a root file or note keeps its title. */
export function withoutQuotes(
  path: string,
  content: string,
  quotes: readonly string[],
): { content: string; removed: number; whole: boolean } {
  const lower = quotes.map((q) => q.toLowerCase());
  const lines = content.split("\n");
  const title = lines[0]?.startsWith("# ") ? lines[0] : undefined;
  // A routine IS its name: one named for the thing goes whole.
  if (isRoutinePath(path) && title && has(title, lower)) {
    return { content: "", removed: lines.filter((l) => l.trim()).length, whole: true };
  }
  const kept = lines.filter((l, i) => (i === 0 && title && !isRoutinePath(path)) || !has(l, lower));
  const removed = lines.length - kept.length;
  const next = kept.join("\n");
  const whole = !(isCoreFile(path) || hasSubstance(next));
  return { content: next, removed, whole };
}

/** LIKE's wildcards in a quote stand for themselves only loosely: one character each. */
const pattern = (quote: string) => `*${quote.replace(/[*%_\\]/g, "_")}*`;

/** Remove every line holding any quote, from every memory file and past conversation. */
export async function forget(ctx: Owned, quotes: readonly string[]): Promise<Forgotten> {
  const out: Forgotten = { edited: 0, deleted: 0, lines: 0, said: 0 };
  // Every file, whole: a user's memory is a few root files, a dozen routines and their
  // notes, small enough to match here exactly rather than trust a search index's stems.
  const files = await rest<{ path: string; content: string }[]>(
    ctx,
    `/memory_files?${mine(ctx)}&select=path,content`,
  );
  for (const file of files) {
    const next = withoutQuotes(file.path, file.content, quotes);
    if (!next.removed) continue;
    out.lines += next.removed;
    if (next.whole) {
      await deleteFile(ctx, file.path);
      if (isDailyPath(file.path)) await deleteDayLines(ctx, file.path);
      out.deleted++;
    } else {
      await writeFile(ctx, file.path, next.content);
      out.edited++;
    }
  }
  for (const quote of quotes) {
    const like = `text=ilike.${encodeURIComponent(pattern(quote))}`;
    const hits = await rest<{ at: string }[]>(
      ctx,
      `/conversation_turns?${mine(ctx)}&${like}&select=at`,
    );
    if (!hits.length) continue;
    await rest(ctx, `/conversation_turns?${mine(ctx)}&${like}`, { method: "DELETE" });
    out.said += hits.length;
  }
  return out;
}
