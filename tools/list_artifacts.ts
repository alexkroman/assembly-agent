import { sessionClientId, tool } from "@alexkroman1/aai";
import { listArtifacts } from "../artifacts.ts";
import { owned } from "../profile.ts";

// "What have you made for me?" Their artifacts, newest first: name, kind and whether
// it's ready, so a later edit or delete can name the right one.

export default tool({
  description:
    "List the artifacts you've built for them (pages, documents, files), newest first, " +
    "with whether each is ready, still building, or failed and why. Use it before " +
    "changing or deleting one when you're not sure which they mean.",
  async execute(_args, ctx) {
    const clientId = sessionClientId(ctx);
    if (!clientId) return { artifacts: [] };
    const all = await listArtifacts(owned(ctx, clientId));
    return {
      artifacts: all.map((a) => ({
        name: a.name,
        slug: a.slug,
        kind: a.kind,
        file: `${a.slug}.${a.extension}`,
        status: a.status,
        ...(a.error ? { error: a.error } : {}),
        updated: a.updated_at,
      })),
    };
  },
});
