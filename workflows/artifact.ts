import { speaker, type WorkflowContext } from "@alexkroman1/aai";
import { sayFailureOnClient, stepDelegate, stepEnvContext } from "@alexkroman1/aai/step";
import {
  artifactSlug,
  asMarkdown,
  freePath,
  listArtifacts,
  MAX_ARTIFACTS,
  titleOf,
} from "../artifacts.ts";
import { readFile, writeFile } from "../memory.ts";
import { owned } from "../profile.ts";
import { WRITER_SYSTEM, writerTask } from "./artifact-prompts.ts";

// Writing an artifact (artifacts.ts): create_artifact or edit_artifact started this run,
// because a file with a search or two behind it takes far longer than a turn. One model
// with web search writes the Markdown; it is saved as artifacts/<name>.md among their
// memory files; the speaker says so. A failure is said on the speaker too.
//
//   write      1 step   for an edit, read the file; write it; save it
//   announce   1 step   ctx.sayOnClient: "Your packing list is saved…"
//
// Writing and saving are one step so a retry never saves a file twice under two names.

/** A new file (`name` and the request), or a change to one (its `path` and the change). */
export type ArtifactInput = {
  clientId: string;
  request: string;
  name?: string | undefined;
  path?: string | undefined;
};

/** Searches and page reads, plus the turn that writes the file. */
export const WRITE_BUDGET = 10;
const WRITE_ATTEMPTS = 2;

export const writer = speaker({
  name: "artifact_writer",
  systemPrompt: WRITER_SYSTEM,
  expectedOutput: "The complete Markdown file, and nothing else.",
  builtinTools: ["brave_search", "visit_webpage"],
  maxSteps: WRITE_BUDGET,
});

type Written = { path: string; name: string } | { gone: true };

export async function artifactFlow(input: ArtifactInput, ctx: WorkflowContext) {
  const written = await ctx.step("write", () => write(input), { maxAttempts: WRITE_ATTEMPTS });
  // The file to change was deleted before the run got to it: nobody is waiting for it.
  if ("gone" in written) return { saved: false };
  await ctx.sayOnClient("announce", input.clientId, {
    event: "artifact",
    text: `Your ${written.name} is ${input.path ? "updated" : "saved"}. It's in your memory files, under artifacts.`,
    data: { path: written.path },
  });
  return { saved: true, path: written.path };
}

export async function write(input: ArtifactInput): Promise<Written> {
  const me = owned(stepEnvContext(), input.clientId);
  if (input.path) {
    const current = await readFile(me, input.path);
    if (!current) return { gone: true };
    const result = await stepDelegate(writer, {
      task: writerTask({ change: input.request, current: current.content }),
    });
    const name = titleOf(current.content) ?? input.path;
    const file = asMarkdown(result.text, name);
    await writeFile(me, input.path, file);
    return { path: input.path, name: titleOf(file) ?? name };
  }
  const name = input.name ?? "Untitled";
  const result = await stepDelegate(writer, {
    task: writerTask({ name, request: input.request }),
  });
  const file = asMarkdown(result.text, name);
  // The name is picked at save time, so one saved meanwhile under it is never overwritten.
  const taken = await listArtifacts(me);
  if (taken.length >= MAX_ARTIFACTS) {
    throw new Error(`You already have ${MAX_ARTIFACTS} artifacts; delete one first.`);
  }
  const path = freePath(
    artifactSlug(name) ?? "untitled",
    taken.map((a) => a.path),
  );
  await writeFile(me, path, file);
  return { path, name };
}

/** Said on the speaker when the run fails for good, or a promised file is silence. */
export const artifactFailure = sayFailureOnClient<ArtifactInput>({
  clientId: (input) => input.clientId,
  event: "artifact",
  text: (_err, input, why) =>
    `Sorry, I couldn't ${input.path ? "change" : "write"} that for you. ${why}`,
});
