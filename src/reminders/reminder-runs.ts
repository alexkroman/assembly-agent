import type { WorkflowClient } from "@alexkroman1/aai";
import { spokenTime } from "@alexkroman1/aai";
import { civilDateIn, clockTimeIn } from "@alexkroman1/aai/experimental";
import { remind } from "#src/shared.ts";

// A reminder's run is started with what a tool needs to read it back, as its `meta`: the
// text, and WHEN in words that don't go stale ("Wed, Dec 2 at 5 PM", "every weekday at
// 8 AM"), never "in ten minutes". Its label is the two together, the line GET /api/tasks
// shows. list_reminders and cancel_reminders read the meta back.

/**
 * The `label` and `meta` a reminder's run starts with: a one-off due at `dueAt`, or a
 * repeating one described by `every` ("every weekday").
 */
export function reminderRun(text: string, dueAt: number, tz?: string, every?: string) {
  const time = spokenTime(clockTimeIn(new Date(dueAt), tz));
  const day = new Date(`${civilDateIn(new Date(dueAt), tz)}T00:00:00Z`).toLocaleDateString(
    "en-US",
    { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" },
  );
  const when = `${every ?? day} at ${time}`;
  return { label: `${text} · ${when}`, meta: { text, when } };
}

export type PendingReminder = { id: string; text: string; when: string };

/**
 * Their reminders that have not gone off yet (a repeating one until it is cancelled).
 * `key` defaults to the session's (agent.ts `workflowKey`: their client id).
 */
export async function pendingReminders(
  workflows: WorkflowClient,
  key = "session",
): Promise<PendingReminder[]> {
  const runs = await workflows.find(remind, key, {
    statuses: ["pending", "running"],
    limit: 100,
  });
  // find answers newest first: reversed, then sorted, so equal times stay oldest first.
  return [...runs]
    .reverse()
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((r) => ({
      id: r.runId,
      // A run started before reminders carried meta: its label says it all.
      text: String(r.meta?.text ?? r.label ?? ""),
      when: String(r.meta?.when ?? ""),
    }));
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
