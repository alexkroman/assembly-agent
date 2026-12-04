import { tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { forget } from "../src/memory/forget.ts";
import { sessionOwner } from "../src/profile.ts";

// "Forget that I told you about the surgery." Cleanup everywhere it is kept (forget.ts):
// every memory file and the saved lines of past conversations. The model quotes the words
// memory holds, found in the files it was given or with search_memory; nothing forgotten
// is echoed back, only counts.

export const MAX_QUOTES = 10;

export default tool({
  description:
    "Forget something everywhere you keep it, when they ask you to forget it: removes " +
    "every line holding any of the quoted words from all your memory files (the root " +
    "files, every daily note, every routine) and from what was said in past conversations. " +
    "First find how memory words it, in the files you were given or with search_memory, " +
    "then quote the distinctive words exactly, e.g. 'Dr. Patel' or 'therapy'. Quote " +
    "narrowly: every line holding a quote goes. Their asking is the yes. Not for " +
    "correcting a fact: use update_memory_file for that.",
  inputSchema: z.object({
    quotes: z
      .array(z.string().trim().min(3).max(200))
      .min(1)
      .max(MAX_QUOTES)
      .describe("Distinctive words naming what to forget, as memory has them"),
  }),
  async execute({ quotes }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    const done = await forget(me, quotes);
    if (!(done.lines || done.said)) {
      return {
        ...done,
        note:
          "Nothing in memory held those words. If you know it's kept, quote it the way " +
          "memory words it; otherwise tell them there was nothing saved to forget.",
      };
    }
    // Counts only: shown the text, a model repeats it ("I've forgotten about Dr. Patel").
    return { ...done, note: "Done. Don't repeat what was forgotten." };
  },
});
