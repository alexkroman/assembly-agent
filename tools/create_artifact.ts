import { tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { MAX_NAME_CHARS, MAX_REQUEST_CHARS } from "../src/artifacts/artifacts.ts";
import { sessionOwner } from "../src/profile.ts";
import { artifact } from "../src/shared.ts";

// "Write me a packing list for Lisbon." A Markdown file to keep, written in the
// background (workflows/artifact.ts) with web search when it needs facts, saved among
// their memory files under artifacts/, and told to them when it's saved (notices.ts).

export default tool({
  description:
    "Write something for them to keep as a Markdown file among their memory files, under " +
    "artifacts/: a plan, a guide, a list, a checklist, a table, notes. Only when they ask " +
    "you to make, write or create one (or say yes to your offer); a question about whether " +
    "you could is answered first, and to change one they already have use edit_artifact. " +
    "It is always Markdown, whatever format they name. When a detail would change what " +
    "you write and they haven't said it, ask first. It takes a minute or two; you tell " +
    "them when it's saved.",
  inputSchema: z.object({
    name: z
      .string()
      .trim()
      .min(2)
      .max(MAX_NAME_CHARS)
      .describe("A short plain name from their words, e.g. 'Packing List'"),
    request: z
      .string()
      .trim()
      .min(3)
      .max(MAX_REQUEST_CHARS)
      .describe(
        "Their request in their own words, with every detail they gave and nothing you " +
          "added: the writer reads it as theirs",
      ),
  }),
  async execute({ name, request }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    // Keyed by the user, so their runs can be listed (GET /api/tasks) and stopped.
    await ctx.workflows.start(
      artifact,
      { clientId: me.clientId, name, request },
      { key: me.clientId, label: `Writing: ${name}` },
    );
    return {
      writing: name,
      note: "Say in one sentence that you're on it; you'll tell them when it's saved.",
    };
  },
});
