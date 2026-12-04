// Checks on a memory file a MODEL rewrote whole, after a conversation (workflows/memorize.ts),
// before it replaces what was there. A rewrite is how a fact gets corrected or forgotten,
// and also how a model mistake loses ten facts at once with nobody there to notice. So,
// as Hermes does for its background reviewer: the dream may ADD freely, but a removal must
// be one it names, and only a few at a time; past that, its new lines are kept and every
// old line stays.

/** Old lines a rewrite may drop without naming them (a reworded or merged bullet). */
export const MAX_SILENT_DROPS = 2;
/** Old lines one rewrite may drop at all, named or not. */
export const MAX_DROPS = 6;

/** A line as compared: no bullet, no case, single spaces. */
const norm = (line: string) =>
  line
    .trim()
    .replace(/^[-*+]\s+/, "")
    .replace(/\s+/g, " ")
    .toLowerCase();

/** The content lines of a Markdown file (not headings or blanks), as compared. */
export function memoryLines(md: string): string[] {
  return md
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("#"))
    .map(norm);
}

export type RewriteCheck = {
  ok: boolean;
  /** Old lines missing from the rewrite. */
  dropped: string[];
  /** Of those, the ones it didn't name as removed. */
  unnamed: string[];
};

/** Whether `after` may replace `before`, given the lines the rewriter said it removed. */
export function checkRewrite(before: string, after: string, removed: readonly string[]) {
  const kept = new Set(memoryLines(after));
  const named = new Set(removed.map(norm));
  const dropped = memoryLines(before).filter((l) => !kept.has(l));
  const unnamed = dropped.filter((l) => !named.has(l));
  return {
    ok: unnamed.length <= MAX_SILENT_DROPS && dropped.length <= MAX_DROPS,
    dropped,
    unnamed,
  } satisfies RewriteCheck;
}

/** `before` whole, plus the lines of `after` it doesn't have: a refused rewrite's additions. */
export function addOnly(before: string, after: string): string {
  const have = new Set(memoryLines(before));
  const added = after
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("#") && !have.has(norm(l)));
  if (!added.length) return before;
  return `${before.trimEnd()}\n${added.map((l) => l.trim()).join("\n")}\n`;
}

const STOP = new Set(
  "that this with from they them their have about what when were will would been also into".split(
    " ",
  ),
);

/** The words a fact is made of: four letters or more, and every token with a digit. */
function factWords(md: string): Set<string> {
  const words = md.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]*/gu) ?? [];
  return new Set(words.filter((w) => (w.length >= 4 || /\d/.test(w)) && !STOP.has(w)));
}

/**
 * The fact words a tidy may lose (reworded filler — "really", "love" for "loves"): a few
 * whatever the size, else this share of them.
 */
export const MAX_WORD_LOSS = 0.1;
export const MIN_WORD_LOSS = 3;

/**
 * Whether a TIDIED file still says what the old one did: every number (dates, ages,
 * counts) kept, and nearly every other content word. A tidy that loses a fact fails this.
 */
export function keepsFacts(before: string, after: string): boolean {
  const old = factWords(before);
  const now = factWords(after);
  const lost = [...old].filter((w) => !now.has(w));
  if (lost.some((w) => /\d/.test(w))) return false;
  return lost.length <= Math.max(MIN_WORD_LOSS, old.size * MAX_WORD_LOSS);
}
