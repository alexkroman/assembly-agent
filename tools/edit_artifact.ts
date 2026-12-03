import { tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { claimForEdit, findArtifact, listArtifacts, MAX_REQUEST_CHARS } from "../artifacts.ts";
import { sessionOwner } from "../profile.ts";
import { artifact } from "../shared.ts";

// "Add a column for the price." Every change to an artifact they already have — content,
// look, a fix — goes through here: the build run rewrites the file with the change and
// keeps the rest, never a second artifact built over the first.

export default tool({
  description:
    "Change an artifact they already have (a page, document or file you built): any " +
    "content, look, layout or fix. Name it as they did or by its slug from " +
    "list_artifacts. Pass the change in their own words. Takes a minute or two; the " +
    "speaker says when it's done.",
  inputSchema: z.object({
    artifact: z.string().trim().min(1).max(80).describe("Its name or slug"),
    change: z
      .string()
      .trim()
      .min(3)
      .max(MAX_REQUEST_CHARS)
      .describe("The change in their own words, with every detail they gave"),
  }),
  async execute({ artifact: said, change }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    const found = findArtifact(await listArtifacts(me), said);
    if (!found) return { error: `They have no artifact called "${said}". Check list_artifacts.` };
    if (!(await claimForEdit(me, found.slug, change))) {
      return { error: `${found.name} is still being built. Try again once it's ready.` };
    }
    await ctx.workflows.start(
      artifact,
      { clientId: me.clientId, slug: found.slug, edit: true },
      { key: me.clientId, label: `Changing: ${found.name}` },
    );
    return { changing: found.name, note: "Say you're on it; the speaker says when it's done." };
  },
});
