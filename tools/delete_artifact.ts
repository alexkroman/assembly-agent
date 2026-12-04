import { tool } from "@alexkroman1/aai";
import { z } from "zod";
import { findArtifact, listArtifacts } from "#src/artifacts/artifacts.ts";
import { deleteFile } from "#src/memory/memory.ts";
import { owned, SIGNED_IN } from "#src/profile.ts";

// "Delete the packing list." The file is gone for good, as Delete on the Memory page.

export default tool({
  description:
    "Permanently delete one of their artifacts, only when they ask you to. Name it as " +
    "they did or by its path from list_artifacts; if more than one could be meant, ask.",
  inputSchema: z.object({
    artifact: z.string().trim().min(1).max(80).describe("Its name or path"),
  }),
  requiresClient: SIGNED_IN,
  async execute({ artifact: said }, ctx, { clientId }) {
    const me = owned(ctx, clientId);
    const found = findArtifact(await listArtifacts(me), said);
    if (!found) return { error: `They have no artifact called "${said}". Check list_artifacts.` };
    await deleteFile(me, found.path);
    return { deleted: found.name };
  },
});
