import { isArtifactPath, MAX_DAILY_CHARS } from "#src/memory/memory.ts";
import { forUser, type Owned, run } from "#src/supabase.ts";

// Artifacts: Markdown files the assistant writes for one person to keep — a packing
// list, a trip plan, a comparison of the quotes it found. Each is a memory file
// (memory.ts) in its own directory, `artifacts/<name>.md`, so the Memory page lists them
// under artifacts/ and they are viewed, edited and deleted there like any other file,
// and read_memory_file reads one back.
//
// create_artifact and edit_artifact start a run (workflows/artifact.ts) that writes the
// file with web search when it needs facts, and queues a notice (notices.ts) when it's saved; a
// new file appears only then.

export const ARTIFACTS_DIR = "artifacts/";
/** Artifacts a person keeps; past this, one has to go before another is written. */
export const MAX_ARTIFACTS = 50;
/** The longest file: memory_files' limit. */
export const MAX_ARTIFACT_CHARS = MAX_DAILY_CHARS;
export const MAX_NAME_CHARS = 80;
export const MAX_REQUEST_CHARS = 4000;
/** A name's part of the path (the table allows 48, leaving room for a "-12" on a repeat). */
const SLUG_CHARS = 40;

/** An artifact as listed: its path, and its name (its `# ` title, else the file name). */
export type ArtifactEntry = { path: string; name: string; updated_at: string; chars: number };

/** A file's slug from a name ("Kyoto Trip Plan" → "kyoto-trip-plan"); undefined if none. */
export function artifactSlug(name: string): string | undefined {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, SLUG_CHARS)
    .replace(/-+$/, "");
  return slug || undefined;
}

export const artifactPath = (slug: string) => `${ARTIFACTS_DIR}${slug}.md`;

/** `artifacts/<base>.md`, or `<base>-2`, `<base>-3`… whichever isn't taken yet. */
export function freePath(base: string, taken: readonly string[]): string {
  const used = new Set(taken);
  let slug = base;
  for (let n = 2; used.has(artifactPath(slug)); n++) slug = `${base}-${n}`;
  return artifactPath(slug);
}

/** The `# ` title of a Markdown file, or undefined. */
export function titleOf(content: string): string | undefined {
  const line = content.split("\n").find((l) => l.startsWith("# "));
  return line?.slice(2).trim() || undefined;
}

/** Every artifact of theirs, by path, each with its title. */
export async function listArtifacts(ctx: Owned): Promise<ArtifactEntry[]> {
  const rows = await run<{ path: string; content: string; updated_at: string }[]>(
    forUser(ctx, "memory_files")
      .select("path,content,updated_at")
      .like("path", `${ARTIFACTS_DIR}*`)
      .order("path", { ascending: true })
      .limit(MAX_ARTIFACTS),
  );
  return rows
    .filter((r) => isArtifactPath(r.path))
    .map((r) => ({
      path: r.path,
      name: titleOf(r.content) ?? r.path.slice(ARTIFACTS_DIR.length, -3),
      updated_at: r.updated_at,
      chars: r.content.length,
    }));
}

/** The artifact a spoken name or path means: its path or slug, its title, then a title holding the words. */
export function findArtifact(
  all: readonly ArtifactEntry[],
  said: string,
): ArtifactEntry | undefined {
  const wanted = said.trim().toLowerCase();
  const slug = artifactSlug(said.replace(/^artifacts\//i, "").replace(/\.md$/i, ""));
  return (
    all.find((a) => a.path === wanted || (slug && a.path === artifactPath(slug))) ??
    all.find((a) => a.name.toLowerCase() === wanted) ??
    all.find((a) => a.name.toLowerCase().includes(wanted))
  );
}

/**
 * The builder's reply as the file: an outer code fence dropped, and a `# name` title
 * added when it has none (the title is how the file is listed). Throws when nothing is
 * left or it is past what a memory file holds.
 */
export function asMarkdown(reply: string, name: string): string {
  let text = reply.trim();
  const fenced = text.match(/^```(?:markdown|md)?\n([\s\S]*?)\n```$/i);
  if (fenced?.[1] !== undefined) text = fenced[1].trim();
  if (!text) throw new Error("The writer wrote nothing.");
  if (!titleOf(text)) text = `# ${name}\n\n${text}`;
  if (text.length > MAX_ARTIFACT_CHARS) {
    throw new Error(`It came out longer than the ${MAX_ARTIFACT_CHARS} characters a file holds.`);
  }
  return `${text}\n`;
}
