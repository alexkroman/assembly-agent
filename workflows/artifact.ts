import { speaker, type WorkflowContext } from "@alexkroman1/aai";
import { stepDelegate, stepEnvContext } from "@alexkroman1/aai/step";
import {
  ARTIFACTS_DIR,
  artifactSlug,
  asMarkdown,
  freePath,
  listArtifacts,
  MAX_ARTIFACTS,
  titleOf,
} from "../src/artifacts/artifacts.ts";
import { readFile, writeFile } from "../src/memory/memory.ts";
import { tell, tellFailure } from "../src/messaging/notices.ts";
import { owned } from "../src/profile.ts";
import { answered } from "./answered.ts";
import { WRITER_SYSTEM, writerTask } from "./artifact-prompts.ts";

// Writing an artifact (artifacts.ts): create_artifact or edit_artifact started this run,
// because a file with a search or two behind it takes far longer than a turn. One model
// with web search writes the Markdown; it is saved as artifacts/<name>.md among their
// memory files; a notice says so (notices.ts). A failure is queued too.
//
//   write      1 step   for an edit, read the file; the writer writes it
//   save       1 step   save it (a new file under a free name)
//   announce   1 step   tell: "Your packing list is saved…", queued for the agent
//
// Writing and saving are separate steps, so a save that fails retries only the save:
// the finished file isn't thrown away, and the error said is the save's own. A save
// retried after it went through finds its file rather than writing a second one.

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
const SAVE_ATTEMPTS = 3;

export const NO_FILE_COMPLAINT =
  "You ended without the file. Answer now with the complete Markdown file and nothing " +
  "else, from what you've already found; don't search again.";

export const writer = speaker({
  name: "artifact_writer",
  systemPrompt: WRITER_SYSTEM,
  expectedOutput: "The complete Markdown file, and nothing else.",
  builtinTools: ["brave_search", "visit_webpage"],
  maxSteps: WRITE_BUDGET,
  // Nobody is waiting on the line: two chances to hand over the file it researched.
  guardrail: answered(NO_FILE_COMPLAINT),
  maxRevisions: 2,
});

/** The file the writer wrote and the name it's announced by, or nothing to change. */
type Draft = { file: string; name: string } | { gone: true };

export async function artifactFlow(input: ArtifactInput, ctx: WorkflowContext) {
  const draft = await ctx.step("write", () => write(input), { maxAttempts: WRITE_ATTEMPTS });
  // The file to change was deleted before the run got to it: nobody is waiting for it.
  if ("gone" in draft) return { saved: false };
  const path = await ctx.step("save", () => save(input, draft.file), {
    maxAttempts: SAVE_ATTEMPTS,
  });
  await tell(ctx, "announce", input.clientId, {
    event: "artifact",
    text: `Your ${draft.name} is ${input.path ? "updated" : "saved"}. It's in your memory files, under artifacts.`,
    data: { path },
  });
  return { saved: true, path };
}

export async function write(input: ArtifactInput): Promise<Draft> {
  if (input.path) {
    const current = await readFile(owned(stepEnvContext(), input.clientId), input.path);
    if (!current) return { gone: true };
    const result = await stepDelegate(writer, {
      task: writerTask({ change: input.request, current: current.content }),
    });
    const name = titleOf(current.content) ?? input.path;
    const file = asMarkdown(result.text, name);
    return { file, name: titleOf(file) ?? name };
  }
  const name = input.name ?? "Untitled";
  const result = await stepDelegate(writer, {
    task: writerTask({ name, request: input.request }),
  });
  return { file: asMarkdown(result.text, name), name };
}

/** Saves the file over the one changed, or as a new one under a name not yet taken. */
export async function save(input: ArtifactInput, file: string): Promise<string> {
  const me = owned(stepEnvContext(), input.clientId);
  if (input.path) {
    await writeFile(me, input.path, file);
    return input.path;
  }
  // The name is picked at save time, so one saved meanwhile under it is never overwritten.
  const taken = await listArtifacts(me);
  const base = artifactSlug(input.name ?? "Untitled") ?? "untitled";
  // A retry of a save that went through: this very file is there already, under its name.
  const mine = taken.filter(
    (a) =>
      a.chars === file.length &&
      (a.path === `${ARTIFACTS_DIR}${base}.md` || a.path.startsWith(`${ARTIFACTS_DIR}${base}-`)),
  );
  for (const a of mine) {
    if ((await readFile(me, a.path))?.content === file) return a.path;
  }
  if (taken.length >= MAX_ARTIFACTS) {
    throw new Error(`You already have ${MAX_ARTIFACTS} artifacts; delete one first.`);
  }
  const path = freePath(
    base,
    taken.map((a) => a.path),
  );
  await writeFile(me, path, file);
  return path;
}

/** Told when the run fails for good, or a promised file is silence. */
export const artifactFailure = tellFailure<ArtifactInput>({
  clientId: (input) => input.clientId,
  event: "artifact",
  text: (_err, input, why) =>
    `Sorry, I couldn't ${input.path ? "change" : "write"} that for you. ${why}`,
});
