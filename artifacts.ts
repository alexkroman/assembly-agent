import { mine, type Owned } from "./profile.ts";
import { rest } from "./supabase.ts";

// Artifacts: things the assistant builds for one person to open and keep, beside the
// conversation rather than in it — a trip planner page, a printable packing list, a CSV of
// the quotes it gathered. One row per artifact in the `artifacts` table (supabase/
// migrations), keyed by the user and a slug made from its name:
//
//   page         a web page or small app: one self-contained HTML file, scripts inline
//   document     a written deliverable, as a printable HTML page (print it to PDF)
//   markdown     a .md file, only when they ask for Markdown
//   spreadsheet  a table, as CSV
//   other        any other plain file (txt, ics, json, srt…), its extension named
//
// create_artifact saves the row as `building` and starts a run (workflows/artifact.ts)
// that writes the file and says on the speaker when it's ready; edit_artifact re-runs it
// over the existing file. The page lists them (ui/artifacts.tsx, routes.ts), and
// server.mjs serves each one to its owner only, under a CSP that sandboxes it away from
// the app (an artifact is model-written, so it never runs as this site).

export const KINDS = ["page", "document", "markdown", "spreadsheet", "other"] as const;
export type ArtifactKind = (typeof KINDS)[number];

/** What each kind is, for the tool's description and the builder. */
export const KIND_PURPOSE: Record<ArtifactKind, string> = {
  page: "a web page or small interactive app (a planner, a tracker, a calculator, a quiz)",
  document: "a written deliverable to read or print (a guide, a plan, a letter, a report)",
  markdown: "a Markdown file, only when they ask for Markdown",
  spreadsheet: "a table of rows and columns, as a CSV file",
  other: "any other plain file (a calendar .ics, a .txt, .json or .srt), extension named",
};

export type ArtifactStatus = "building" | "ready" | "failed";

/** A row as the page and the tools see it: no content. */
export type ArtifactEntry = {
  slug: string;
  kind: ArtifactKind;
  extension: string;
  name: string;
  status: ArtifactStatus;
  error: string | null;
  updated_at: string;
};
export type Artifact = ArtifactEntry & { request: string; content: string };

/** Artifacts a person keeps; past this, one has to go before another is built. */
export const MAX_ARTIFACTS = 50;
/** The longest file (the table's check): a rich single-file page fits well inside it. */
export const MAX_ARTIFACT_CHARS = 300_000;
/** The longest request kept, as they said it plus every later change. */
export const MAX_REQUEST_CHARS = 4000;
export const MAX_NAME_CHARS = 80;
/** A slug's length (the table allows 48, leaving room for a "-12" on a repeat name). */
const SLUG_CHARS = 40;

const EXTENSION_RE = /^[a-z0-9]{1,8}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const isArtifactSlug = (slug: string) => SLUG_RE.test(slug);

const FIXED_EXTENSION: Record<Exclude<ArtifactKind, "other">, string> = {
  page: "html",
  document: "html",
  markdown: "md",
  spreadsheet: "csv",
};

/**
 * The file's extension: fixed by the kind, or for `other` the one asked for (".ICS"
 * → "ics"). Undefined for an `other` with no usable extension. HTML is a page or a
 * document, never `other`: those are the kinds the builder writes it well for.
 */
export function extensionFor(kind: ArtifactKind, requested?: string): string | undefined {
  if (kind !== "other") return FIXED_EXTENSION[kind];
  const ext = (requested ?? "").trim().toLowerCase().replace(/^\./, "");
  return EXTENSION_RE.test(ext) && !/^html?$/.test(ext) ? ext : undefined;
}

/** Whether a file of this extension is shown as a web page (rather than as text). */
export const isHtml = (extension: string) => extension === "html";

/** A slug from a name ("Kyoto Trip Planner" → "kyoto-trip-planner"); undefined if none. */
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

/** `base`, or `base-2`, `base-3`… whichever no artifact of theirs has yet. */
export function freeSlug(base: string, taken: readonly string[]): string {
  const used = new Set(taken);
  let slug = base;
  for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
  return slug;
}

const ENTRY = "slug,kind,extension,name,status,error,updated_at";
const enc = encodeURIComponent;

/** Every artifact of theirs, most recently changed first, without content. */
export async function listArtifacts(ctx: Owned): Promise<ArtifactEntry[]> {
  return await rest<ArtifactEntry[]>(
    ctx,
    `/artifacts?${mine(ctx)}&select=${ENTRY}&order=updated_at.desc&limit=${MAX_ARTIFACTS}`,
  );
}

/** One artifact of theirs, whole; undefined when they have none by that slug. */
export async function readArtifact(ctx: Owned, slug: string): Promise<Artifact | undefined> {
  if (!isArtifactSlug(slug)) return undefined;
  const rows = await rest<Artifact[]>(
    ctx,
    `/artifacts?${mine(ctx)}&slug=eq.${enc(slug)}&select=${ENTRY},request,content&limit=1`,
  );
  return rows[0];
}

export type NewArtifact = { name: string; kind: ArtifactKind; extension: string; request: string };

/**
 * Save a new artifact as `building`, under a slug of its own; its slug, or why not.
 * The caller starts the run that builds it.
 */
export async function addArtifact(
  ctx: Owned,
  artifact: NewArtifact,
): Promise<{ slug: string } | { error: string }> {
  const name = artifact.name.trim().slice(0, MAX_NAME_CHARS);
  const base = artifactSlug(name);
  if (!base) return { error: "Give it a name with some letters or numbers in it." };
  const existing = await listArtifacts(ctx);
  if (existing.length >= MAX_ARTIFACTS) {
    return {
      error: `They already have ${MAX_ARTIFACTS} artifacts, the most kept. One has to be deleted first.`,
    };
  }
  const slug = freeSlug(
    base,
    existing.map((a) => a.slug),
  );
  await rest(ctx, "/artifacts", {
    method: "POST",
    body: {
      client_id: ctx.clientId,
      slug,
      kind: artifact.kind,
      extension: artifact.extension,
      name,
      request: artifact.request.slice(0, MAX_REQUEST_CHARS),
      status: "building",
    },
    prefer: "return=minimal",
  });
  return { slug };
}

/**
 * Claim an artifact of theirs for a rebuild with `change` added to its request: false
 * when there is none by that slug or a build of it is already running (one at a time,
 * so two edits never race to save over each other).
 */
export async function claimForEdit(ctx: Owned, slug: string, change: string): Promise<boolean> {
  const current = await readArtifact(ctx, slug);
  if (!current || current.status === "building") return false;
  // Every change is kept with what was first asked: the builder reads the whole story,
  // and the newest change wins where they disagree. The oldest changes go first.
  const request = `${current.request}\n\nThen: ${change}`.slice(-MAX_REQUEST_CHARS);
  const won = await rest<unknown[]>(
    ctx,
    `/artifacts?${mine(ctx)}&slug=eq.${enc(slug)}&status=neq.building&select=slug`,
    {
      method: "PATCH",
      body: { status: "building", error: null, request },
      prefer: "return=representation",
    },
  );
  return won.length > 0;
}

/** The built file, saved and marked ready; false when it was deleted while it was built. */
export async function saveBuilt(ctx: Owned, slug: string, content: string): Promise<boolean> {
  const saved = await rest<unknown[]>(
    ctx,
    `/artifacts?${mine(ctx)}&slug=eq.${enc(slug)}&select=slug`,
    {
      method: "PATCH",
      body: { status: "ready", content, error: null, updated_at: new Date().toISOString() },
      prefer: "return=representation",
    },
  );
  return saved.length > 0;
}

/** A build that failed for good: the row says why, and keeps the file it had, if any. */
export async function markFailed(ctx: Owned, slug: string, why: string): Promise<void> {
  await rest(ctx, `/artifacts?${mine(ctx)}&slug=eq.${enc(slug)}`, {
    method: "PATCH",
    body: { status: "failed", error: why.slice(0, 300), updated_at: new Date().toISOString() },
    prefer: "return=minimal",
  });
}

/** Delete one of theirs; whether there was one to delete. */
export async function deleteArtifact(ctx: Owned, slug: string): Promise<boolean> {
  if (!isArtifactSlug(slug)) return false;
  const gone = await rest<unknown[]>(
    ctx,
    `/artifacts?${mine(ctx)}&slug=eq.${enc(slug)}&select=slug`,
    { method: "DELETE", prefer: "return=representation" },
  );
  return gone.length > 0;
}

/** The artifact of theirs a spoken name or slug means: exact slug first, then by name. */
export function findArtifact(
  all: readonly ArtifactEntry[],
  said: string,
): ArtifactEntry | undefined {
  const wanted = said.trim().toLowerCase();
  const slug = artifactSlug(said);
  return (
    all.find((a) => a.slug === wanted || a.slug === slug) ??
    all.find((a) => a.name.toLowerCase() === wanted) ??
    all.find((a) => a.name.toLowerCase().includes(wanted))
  );
}

/**
 * The builder's reply as the file: an outer code fence dropped, and HTML that came back
 * as a fragment wrapped as a whole document. Throws when nothing is left or it is too
 * long to keep.
 */
export function asFile(extension: string, reply: string, name: string): string {
  let text = reply.trim();
  const fenced = text.match(/^```[\w.+-]*\n([\s\S]*?)\n```$/);
  if (fenced?.[1] !== undefined) text = fenced[1].trim();
  if (!text) throw new Error("The builder wrote nothing.");
  if (isHtml(extension) && !/<html[\s>]/i.test(text)) {
    text = [
      "<!doctype html>",
      '<html lang="en">',
      '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
      `<title>${escapeHtml(name)}</title></head>`,
      `<body>${text}</body>`,
      "</html>",
    ].join("\n");
  }
  if (text.length > MAX_ARTIFACT_CHARS) {
    throw new Error(`It came out longer than the ${MAX_ARTIFACT_CHARS} characters kept.`);
  }
  return `${text}\n`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}
