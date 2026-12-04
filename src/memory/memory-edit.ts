// Edits to a root memory file made DURING a conversation (tools/update_memory_file.ts), as
// a short batch of operations instead of the whole file resent (Hermes's memory tool): a
// voice turn shouldn't wait on 8,000 characters of output, and a rewrite from memory is
// how ten unrelated facts get lost at once. Each operation names exactly what it touches;
// the batch applies all or nothing, and the size limit is checked only on the RESULT, so
// one call can make room and add the new fact.

export type MemoryEdit =
  | { op: "add"; text: string }
  | { op: "replace"; old: string; new: string }
  | { op: "remove"; old: string };

export type EditResult = { ok: true; content: string } | { ok: false; error: string };

/** Where `needle` occurs in `hay`: every start index. */
function occurrences(hay: string, needle: string): number[] {
  const at: number[] = [];
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) at.push(i);
  return at;
}

/** The one place `old` occurs, or why it can't be used. */
function locate(content: string, old: string): { at: number } | { error: string } {
  if (!old.trim()) return { error: "old is empty: quote the text to change, word for word." };
  const at = occurrences(content, old);
  const [first] = at;
  if (first === undefined) return { error: `"${old}" isn't in the file: quote it word for word.` };
  if (at.length === 1) return { at: first };
  return { error: `"${old}" is in the file ${at.length} times: quote more of the line.` };
}

/** A line to add, as a bullet unless it is already Markdown structure. */
const asLine = (text: string) => {
  const one = text.replace(/\s+/g, " ").trim();
  return /^([-*+] |#)/.test(one) ? one : `- ${one}`;
};

/** `content` with every edit applied in order, or the first one that can't be. */
export function applyEdits(content: string, edits: readonly MemoryEdit[]): EditResult {
  let out = content;
  for (const [i, edit] of edits.entries()) {
    const which = `Edit ${i + 1} (${edit.op})`;
    if (edit.op === "add") {
      if (!edit.text.trim()) return { ok: false, error: `${which}: text is empty.` };
      out = `${out.replace(/\s*$/, "")}\n${asLine(edit.text)}\n`;
      continue;
    }
    const found = locate(out, edit.old);
    if ("error" in found) return { ok: false, error: `${which}: ${found.error}` };
    const end = found.at + edit.old.length;
    if (edit.op === "replace") {
      out = out.slice(0, found.at) + edit.new + out.slice(end);
      continue;
    }
    // remove: the whole line(s) the quote sits on, so no stub of a bullet is left behind.
    const start = out.lastIndexOf("\n", found.at - 1) + 1;
    const stop = out.indexOf("\n", end - 1);
    out = out.slice(0, start) + (stop < 0 ? "" : out.slice(stop + 1));
  }
  if (!out.trim()) return { ok: false, error: "That would empty the file; keep its heading." };
  return { ok: true, content: out.endsWith("\n") ? out : `${out}\n` };
}
