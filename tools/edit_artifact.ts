import { tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { findArtifact, listArtifacts, MAX_REQUEST_CHARS } from "../src/artifacts/artifacts.ts";
import { sessionOwner } from "../src/profile.ts";
import { artifact } from "../src/shared.ts";

// "Add sunscreen to the packing list." A change to an artifact they already have: the
// run rewrites the file with the change and keeps the rest, never a second file.

export default tool({
  description:
    "Change an artifact they already have (a Markdown file you wrote, under artifacts/): " +
    "add, remove, reorder, rewrite or fix anything in it. Name it as they did or by its " +
    "path from list_artifacts, and pass the change in their own words. Takes a minute; " +
    "you tell them when it's saved.",
  inputSchema: z.object({
    artifact: z.string().trim().min(1).max(80).describe("Its name or path"),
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
    await ctx.workflows.start(
      artifact,
      { clientId: me.clientId, path: found.path, request: change },
      { key: me.clientId, label: `Changing: ${found.name}` },
    );
    return { changing: found.name, note: "Say you're on it; you'll tell them when it's saved." };
  },
});
