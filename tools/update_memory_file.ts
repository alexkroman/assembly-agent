import { tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { CORE_FILES, isCoreFile, MAX_CORE_CHARS, writeFile } from "../memory.ts";
import { sessionOwner } from "../profile.ts";

// Rewriting a root file when they ask: "call yourself Juniper" (IDENTITY.md), "be more
// sarcastic" (SOUL.md), "forget that I said I hate cilantro" (MEMORY.md). The whole file
// is given, so the model must start from what was loaded at the start of the session.
export default tool({
  description:
    "Rewrite one of your root memory files when they ask you to change who you are " +
    "(SOUL.md, IDENTITY.md), what you know about them (USER.md), or to forget or correct " +
    "something you remember (MEMORY.md). Give the WHOLE new file: start from its current " +
    "content and change only what they asked.",
  inputSchema: z.object({
    path: z.enum(CORE_FILES),
    content: z.string().max(MAX_CORE_CHARS).describe("The whole new file, Markdown"),
  }),
  async execute({ path, content }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    // The schema already says so; checked again because a direct call skips the schema.
    if (!isCoreFile(path)) return toolFailure(`${path} can't be rewritten.`);
    if (!content.trim())
      return toolFailure("That would empty the file; keep at least its heading.");
    await writeFile(me, path, content.endsWith("\n") ? content : `${content}\n`);
    return { saved: path };
  },
});
