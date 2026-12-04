import { tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import {
  CORE_FILES,
  isCoreFile,
  MAX_CORE_CHARS,
  readFile,
  usage,
  writeFile,
} from "#src/memory/memory.ts";
import { applyEdits } from "#src/memory/memory-edit.ts";
import { sessionOwner } from "#src/profile.ts";

// Changing a root file when they ask: "call yourself Juniper" (IDENTITY.md), "be more
// sarcastic" (SOUL.md), "forget that I said I hate cilantro" (MEMORY.md), or making room
// when remember says a file is full. A batch of edits applied to the file as it is NOW
// (memory-edit.ts), so a fact remember added earlier in this conversation survives.

const quote = (what: string) =>
  z.string().max(MAX_CORE_CHARS).describe(`${what}, copied word for word from the file`);

export default tool({
  description:
    "Change one of your root memory files when they ask you to change who you are " +
    "(SOUL.md, IDENTITY.md), what you know about them (USER.md), what they want to hear " +
    "about from watches and alerts (NOTIFICATIONS.md), or to correct something you " +
    "remember (MEMORY.md), including a limit they add to a line already saved; also to make room when remember says a file is " +
    "full. Give only the edits, in one call: replace swaps quoted text for new text, " +
    "remove deletes the line(s) the quoted text is on, add appends a line. Quote text " +
    "exactly as the file says it. All apply or none do, and the size limit counts only the " +
    "result, so one call can merge or drop old lines and add a new one.",
  inputSchema: z.object({
    path: z.enum(CORE_FILES),
    edits: z
      .array(
        z.discriminatedUnion("op", [
          z.object({
            op: z.literal("replace"),
            old: quote("The text to change"),
            new: z.string().max(MAX_CORE_CHARS).describe("What it becomes"),
          }),
          z.object({ op: z.literal("remove"), old: quote("Text on the line(s) to delete") }),
          z.object({
            op: z.literal("add"),
            text: z.string().max(300).describe("One new line, a fact not a command"),
          }),
        ]),
      )
      .min(1)
      .max(20),
  }),
  async execute({ path, edits }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    // The schema already says so; checked again because a direct call skips the schema.
    if (!isCoreFile(path)) return toolFailure(`${path} can't be changed.`);
    const current = (await readFile(me, path)).content;
    const result = applyEdits(current, edits);
    if (!result.ok) {
      return toolFailure(`Nothing saved. ${result.error} ${path} now:\n${current}`);
    }
    if (result.content.trimEnd().length > MAX_CORE_CHARS) {
      return toolFailure(
        `Nothing saved: the result would be over ${MAX_CORE_CHARS} characters. Add ` +
          `edits that merge or drop old lines, in one call. ${path} now:\n${current}`,
      );
    }
    await writeFile(me, path, result.content);
    // No file echoed back: shown it, a model goes looking for more to fix (Hermes).
    return { saved: path, now: usage(path, result.content), note: "Done; don't repeat it." };
  },
});
