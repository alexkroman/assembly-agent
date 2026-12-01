import { tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { appendLine } from "../memory.ts";
import { sessionOwner } from "../profile.ts";

// "Remember that I'm allergic to peanuts." Most things need no tool: after every
// conversation the dream folds what lasts into MEMORY.md (workflows/memorize.ts). This is
// for when they ASK, so it is written now, a bullet at the end of the file. Facts about
// themselves go to USER.md, everything else to MEMORY.md, as Muse keeps them.
export default tool({
  description:
    "Write something to memory now, when they explicitly ask you to remember it, e.g. " +
    "'remember that the dog is allergic to chicken'. Not needed for things said in passing: " +
    "those are remembered after the conversation. Not for their name, address or phone: " +
    "use update_profile for those.",
  inputSchema: z.object({
    fact: z
      .string()
      .trim()
      .min(3)
      .max(300)
      .describe("One short standalone sentence, e.g. 'Biscuit the dog is allergic to chicken'"),
    about_them: z
      .boolean()
      .default(false)
      .describe("True when it is about who they are (goes in USER.md), else MEMORY.md"),
  }),
  async execute({ fact, about_them }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    const file = about_them ? "USER.md" : "MEMORY.md";
    await appendLine(me, file, `- ${fact.replace(/\s+/g, " ")}`);
    return { remembered: fact, in: file };
  },
});
