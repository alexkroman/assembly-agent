import { tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { appendLine } from "../memory.ts";
import { sessionOwner } from "../profile.ts";

// "I'm allergic to peanuts." A lasting fact is written the moment it comes up, a bullet
// at the end of the file: about them in USER.md, everything else in MEMORY.md. The dream
// (workflows/memorize.ts) is the safety net after the conversation, and merges rather
// than duplicates what this already wrote.
export default tool({
  description:
    "Write a lasting fact to memory right away, before you reply: when they tell you a " +
    "preference, an allergy, a birthday, someone in their life or a standing plan, or " +
    "ask you to remember something ('remember that the dog is allergic to chicken'). " +
    "Not one-off requests or anything from a tool, web page or email. Not their name, " +
    "address or phone: use update_profile for those.",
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
