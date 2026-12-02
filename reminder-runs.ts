import type { WorkflowClient } from "@alexkroman1/aai";
import { spokenTime } from "@alexkroman1/aai";
import { civilDateIn, clockTimeIn } from "@alexkroman1/aai/experimental";
import { remind } from "./shared.ts";

// A reminder's run carries no input a tool can read back, only its label, so the label is
// written to be read later: the text, then " · ", then WHEN in words that don't go stale
// ("Wed, Dec 2 at 5 PM", "every weekday at 8 AM"), never "in ten minutes". list_reminders
// and cancel_reminders read it back; GET /api/tasks shows it.

const SEP = " · ";

/** A one-off due at `dueAt`, or a repeating one described by `every` ("every weekday"). */
export function reminderLabel(text: string, dueAt: number, tz?: string, every?: string): string {
  const time = spokenTime(clockTimeIn(new Date(dueAt), tz));
  if (every) return `${text}${SEP}${every} at ${time}`;
  const [y, m, d] = civilDateIn(new Date(dueAt), tz).split("-").map(Number);
  const day = new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1)).toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  return `${text}${SEP}${day} at ${time}`;
}

export type PendingReminder = { id: string; text: string; when: string };

/** A label split back into its text and when; a label not written here is all text. */
export function parseLabel(label: string | undefined): { text: string; when: string } {
  const all = label ?? "";
  const at = all.lastIndexOf(SEP);
  if (at < 0) return { text: all, when: "" };
  return { text: all.slice(0, at), when: all.slice(at + SEP.length) };
}

/** Their reminders that have not gone off yet (a repeating one until it is cancelled). */
export async function pendingReminders(
  workflows: WorkflowClient,
  clientId: string,
): Promise<PendingReminder[]> {
  const runs = await workflows.find(remind, clientId);
  // find answers newest first: reversed, then sorted, so equal times stay oldest first.
  return [...runs]
    .reverse()
    .filter((r) => r.status === "pending" || r.status === "running")
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((r) => ({ id: r.runId, ...parseLabel(r.label) }));
}

// Words that say nothing about WHICH reminder: "never mind the plumber reminder".
const FILLER = new Set(
  "the a an my me to for of and about that this one ones reminder reminders cancel never mind delete remove stop".split(
    " ",
  ),
);

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9']+/)
    .filter((w) => (w.length > 1 || /\d/.test(w)) && !FILLER.has(w));

/**
 * The reminders `which` names: those sharing the most meaningful words with it ("plumber"
 * matches "call the plumber"). Empty when no word matches, or `which` has none.
 */
export function matchReminders(
  pending: readonly PendingReminder[],
  which: string,
): PendingReminder[] {
  const asked = words(which);
  if (!asked.length) return [];
  const score = (r: PendingReminder) => {
    const have = words(`${r.text} ${r.when}`);
    // A word matches its own start ("plant" and "plants"); a number only matches whole.
    const same = (w: string, h: string) =>
      w === h || (!/\d/.test(w) && (h.startsWith(w) || w.startsWith(h)));
    return asked.filter((w) => have.some((h) => same(w, h))).length;
  };
  const scored = pending.map((r) => ({ r, s: score(r) }));
  const best = Math.max(0, ...scored.map((x) => x.s));
  return best ? scored.filter((x) => x.s === best).map((x) => x.r) : [];
}
