import { tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { isMemoryPath, readable, readFile } from "../src/memory/memory.ts";
import { sessionOwner } from "../src/profile.ts";

// The root files and the last two daily notes are already in the prompt (context.ts);
// an older day's note is listed there by path and read here when it would help.
export default tool({
  description:
    "Read one of your memory files: usually an older daily note listed at the start, " +
    "e.g. memory/2026-11-03.md, when they ask what you talked about or what they asked " +
    "you on that day ('what recipe did I ask you about on November 3rd?').",
  inputSchema: z.object({
    path: z
      .string()
      .max(60)
      .describe("e.g. 'memory/2026-11-03.md', 'routines/booking-a-table.md' or 'MEMORY.md'"),
  }),
  async execute({ path }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    if (!isMemoryPath(path)) return toolFailure(`${path} isn't one of your memory files.`);
    const file = await readFile(me, path);
    if (!file) return toolFailure(`There is no ${path}.`);
    return { path, content: readable(file.content) };
  },
});
