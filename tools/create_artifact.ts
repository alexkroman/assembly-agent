import { tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import {
  addArtifact,
  extensionFor,
  KIND_PURPOSE,
  KINDS,
  MAX_NAME_CHARS,
  MAX_REQUEST_CHARS,
} from "../artifacts.ts";
import { sessionOwner } from "../profile.ts";
import { artifact } from "../shared.ts";

// "Make me a packing list I can print." Something to open and keep, built in the
// background (workflows/artifact.ts) with web search when it needs facts, saved for the
// page's Artifacts sheet, and announced on the speaker when it's ready.

const kinds = KINDS.map((k) => `${k}: ${KIND_PURPOSE[k]}`).join("; ");

export default tool({
  description:
    "Build something for them to open and keep on the page: a web page or small app, a " +
    "printable document, a Markdown file, a spreadsheet or another file. Only when they " +
    "ask you to make, build, create or write one (or say yes to your offer); a question " +
    "about whether you could is answered first, and to change one they already have use " +
    "edit_artifact. When a detail would change what you build and they haven't said it, " +
    "ask first. It takes a minute or two; the speaker says when it's ready. Kinds: " +
    `${kinds}. A write-up with no format named is a document.`,
  inputSchema: z.object({
    kind: z.enum(KINDS).describe("What it is; a write-up with no format named is a document"),
    name: z
      .string()
      .trim()
      .min(2)
      .max(MAX_NAME_CHARS)
      .describe(
        "A short plain name from their words, e.g. 'Trip Planner' for 'make me a trip planner'",
      ),
    request: z
      .string()
      .trim()
      .min(3)
      .max(MAX_REQUEST_CHARS)
      .describe(
        "Their request in their own words, with every detail they gave and nothing you " +
          "added: the builder reads it as theirs",
      ),
    extension: z
      .string()
      .max(10)
      .optional()
      .describe("Only for kind other: the file's extension, e.g. 'ics' or 'txt'"),
  }),
  async execute({ kind, name, request, extension }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    const ext = extensionFor(kind, extension);
    if (!ext) {
      return { error: "For kind other, name the file's extension (not html), e.g. 'ics'." };
    }
    const added = await addArtifact(me, { name, kind, extension: ext, request });
    if ("error" in added) return added;
    // Keyed by the user, so their runs can be listed (GET /api/tasks) and stopped.
    await ctx.workflows.start(
      artifact,
      { clientId: me.clientId, slug: added.slug },
      { key: me.clientId, label: `Building: ${name}` },
    );
    return {
      building: true,
      slug: added.slug,
      note: "Say in one sentence that you're on it; the speaker says when it's ready.",
    };
  },
});
