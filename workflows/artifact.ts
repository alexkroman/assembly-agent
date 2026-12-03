import { speaker, type WorkflowContext } from "@alexkroman1/aai";
import { sayFailureOnClient, stepDelegate, stepEnvContext } from "@alexkroman1/aai/step";
import { type ArtifactKind, asFile, markFailed, readArtifact, saveBuilt } from "../artifacts.ts";
import { owned } from "../profile.ts";
import { builderSystem, builderTask } from "./artifact-prompts.ts";

// Building an artifact (artifacts.ts): create_artifact or edit_artifact saved the row as
// `building` and started this run, because writing a whole page with a search or two
// first takes far longer than a turn. One model with web search writes the file; it is
// saved; the speaker says it's ready. A failure marks the row failed with the reason
// (keeping the file it had, for an edit) and is said on the speaker too.
//
//   build      1 step   read the row, write the file, save it
//   announce   1 step   ctx.sayOnClient: "Your trip planner is ready…"
//
// Build and save are one step so the file itself, up to MAX_ARTIFACT_CHARS, is never
// journaled; a retry writes it again.

export type ArtifactInput = { clientId: string; slug: string; edit?: boolean | undefined };

/** Searches and page reads, plus the turn that writes the file. */
export const BUILD_BUDGET = 10;
/** Room for a rich single-file page, which is long. */
export const BUILD_MAX_TOKENS = 32_000;
const BUILD_ATTEMPTS = 2;

/** The builder for one kind of file: a model that may search first, then answers the file. */
export function builder(kind: ArtifactKind, extension: string) {
  return speaker({
    name: "artifact_builder",
    systemPrompt: builderSystem(kind, extension),
    expectedOutput: `The complete .${extension} file, and nothing else.`,
    builtinTools: ["brave_search", "visit_webpage"],
    maxSteps: BUILD_BUDGET,
    maxOutputTokens: BUILD_MAX_TOKENS,
  });
}

type Built = { name: string; chars: number } | { deleted: true };

export async function artifactFlow(input: ArtifactInput, ctx: WorkflowContext) {
  const built = await ctx.step("build", () => build(input), { maxAttempts: BUILD_ATTEMPTS });
  // Deleted while it was being built: nobody is waiting for it any more.
  if ("deleted" in built) return { slug: input.slug, saved: false };
  await ctx.sayOnClient("announce", input.clientId, {
    event: "artifact",
    text: `Your ${built.name} is ${input.edit ? "updated" : "ready"}. It's under Artifacts on the page.`,
    data: { slug: input.slug },
  });
  return { slug: input.slug, saved: true, chars: built.chars };
}

export async function build(input: ArtifactInput): Promise<Built> {
  const me = owned(stepEnvContext(), input.clientId);
  const row = await readArtifact(me, input.slug);
  if (!row) return { deleted: true };
  const current = input.edit && row.content ? row.content : undefined;
  const result = await stepDelegate(builder(row.kind, row.extension), {
    task: builderTask(row.name, row.request, current),
  });
  // Nothing written, or too long to keep: a throw, so the step's second attempt asks again.
  const file = asFile(row.extension, result.text, row.name);
  return (await saveBuilt(me, input.slug, file))
    ? { name: row.name, chars: file.length }
    : { deleted: true };
}

const said = sayFailureOnClient<ArtifactInput>({
  clientId: (input) => input.clientId,
  event: "artifact",
  text: (_err, input, why) =>
    `Sorry, I couldn't ${input.edit ? "change" : "build"} that for you. ${why}`,
  data: (input) => ({ slug: input.slug }),
});

/** The row says why it failed (the page shows it), then the speaker does. */
export const artifactFailure = {
  maxAttempts: said.maxAttempts,
  run: async (err: Error, failed: Parameters<typeof said.run>[1]) => {
    const { clientId, slug } = failed.input;
    await markFailed(owned(stepEnvContext(), clientId), slug, err.message).catch(() => {});
    await said.run(err, failed);
  },
};
