import { tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { deleteArtifact, findArtifact, listArtifacts } from "../artifacts.ts";
import { sessionOwner } from "../profile.ts";

// "Delete the packing list." Gone for good, file and all; a build still running for it
// finds nothing to save and ends quietly.

export default tool({
  description:
    "Permanently delete one of their artifacts, only when they ask you to. Name it as " +
    "they did or by its slug from list_artifacts; if more than one could be meant, ask.",
  inputSchema: z.object({
    artifact: z.string().trim().min(1).max(80).describe("Its name or slug"),
  }),
  async execute({ artifact: said }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    const found = findArtifact(await listArtifacts(me), said);
    if (!found) return { error: `They have no artifact called "${said}". Check list_artifacts.` };
    await deleteArtifact(me, found.slug);
    return { deleted: found.name };
  },
});
