import { sessionClientId, tool } from "@alexkroman1/aai";
import { listArtifacts } from "../src/artifacts/artifacts.ts";
import { owned } from "../src/profile.ts";

// "What have you written for me?" Their artifacts by name, each with its path, so a
// later read (read_memory_file), change or delete names the right one.

export default tool({
  description:
    "List the artifacts you've written for them (Markdown files under artifacts/), each " +
    "with its title and path. To say what one says, open it with read_memory_file.",
  async execute(_args, ctx) {
    const clientId = sessionClientId(ctx);
    if (!clientId) return { artifacts: [] };
    const all = await listArtifacts(owned(ctx, clientId));
    return {
      artifacts: all.map((a) => ({ name: a.name, path: a.path, updated: a.updated_at })),
    };
  },
});
