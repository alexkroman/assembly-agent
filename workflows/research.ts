import { TEXTBELT_MAX_MESSAGE_CHARS } from "@alexkroman1/aai/channels";
import {
  citedSources,
  type DeepResearchSource,
  deepResearchWorkflow,
} from "@alexkroman1/aai/experimental";
import { z } from "zod";
import { tell, tellFailure } from "#src/messaging/notices.ts";
import { BRIEF_SYSTEM, reportSystem, SPOKEN_SUMMARY_SYSTEM } from "./research-prompts.ts";
import { TEXT_STEP, type Texted, textOwner } from "./text.ts";

const NOT_SIGNED_IN = { sent: false as const, why: "nobody is signed in to text." };

// Deep research: the SDK's deepResearchWorkflow (brief, plan, one researcher per angle,
// gaps, second wave, report), with a speaker's prompts and delivery. Minutes of work, so
// it can't happen in the conversation: the session hangs up FOLLOWUP_MS after the reply
// and a tool call has 30 s. deep_research starts this run and answers at once; the run
// queues a summary for the live agent to tell when it lands (notices.ts), and texts the
// report only when they asked for it. A failure is queued too, then still fails the run, so the page's
// Running panel shows it with its reason.
//
//   writeBrief … writeReport   the SDK's steps, under the SDK's names
//   text, announce             delivery: the phone if asked, then tell (notices.ts)
//   onFailure                  tellFailure, run by the ENGINE once the run has failed
//
// The failure announcement was a body `catch` with its own `announceFailure` step; as an
// engine hook it no longer fires for a throw that is not the run failing (a cancel, a
// journal outage the engine retries), and its step is the engine's `onFailure`. A run
// that was mid-retry on `announceFailure` across the change fails again on replay and says
// it from `onFailure` under the same `${runId}:failed` id, so a device that did hear the
// first one drops the repeat.

/**
 * The report body the model is asked for. One text is TEXTBELT_MAX_MESSAGE_CHARS (the
 * channel cuts past it), and the title and source URLs share it, so the body gets most
 * of it and withSources drops trailing sources rather than let a URL be cut in half.
 */
export const REPORT_BODY_CHARS = 650;

export const ResearchInputSchema = z.object({
  topic: z.string().describe("What to research, as they asked it"),
  clientId: z.string().optional().describe("The speaker to announce it on, if any"),
  text: z.boolean().optional().describe("Whether they asked for the report by text"),
});

export type ResearchInput = z.infer<typeof ResearchInputSchema>;

export const researchWorkflow = deepResearchWorkflow({
  description: "Research a topic in depth, tell them the gist, and text it if asked",
  input: ResearchInputSchema,
  // brave_search rather than the keyless web_search: this agent has the key, and the
  // answers it finds are what the speaker says. The budget is the SDK's default.
  researcher: { builtinTools: ["brave_search", "visit_webpage"] },
  prompts: {
    brief: BRIEF_SYSTEM,
    report: reportSystem(REPORT_BODY_CHARS),
    summary: SPOKEN_SUMMARY_SYSTEM,
  },
  deliver: async (result, input, ctx) => {
    const report = withSources(input.topic, result.report, result.sources);
    const texted: Texted = input.text
      ? await ctx.step(
          "text",
          () => (input.clientId ? textOwner(input.clientId, report) : NOT_SIGNED_IN),
          TEXT_STEP,
        )
      : { sent: false };
    if (input.clientId) {
      await tell(ctx, "announce", input.clientId, {
        event: "research",
        text: readyText(input.topic, result.summary, texted),
        data: { topic: input.topic },
      });
    }
    return {
      topic: input.topic,
      summary: result.summary,
      sources: result.sources.length,
      texted,
      announced: Boolean(input.clientId),
    };
  },
  // A job that was promised minutes ago must not just go quiet.
  onFailure: tellFailure<ResearchInput>({
    clientId: (input) => input.clientId,
    event: "research",
    text: (_err, input, why) => `Sorry, the research on ${input.topic} didn't finish. ${why}`,
  }),
});

/**
 * Title, the report, and the sources it cites, within one text. The URLs are ours, never
 * retyped by a model; the ones that don't fit are dropped whole, last first.
 */
export function withSources(
  topic: string,
  body: string,
  sources: readonly DeepResearchSource[],
  max = TEXTBELT_MAX_MESSAGE_CHARS,
): string {
  const text = `Research: ${topic}\n\n${body.trim()}`;
  const cited = citedSources(body, sources).map((one) => `[${one.number}] ${one.url}`);
  while (cited.length > 0) {
    const full = `${text}\n\nSources:\n${cited.join("\n")}`;
    if (full.length <= max) return full;
    cited.pop();
  }
  return text;
}

/** What the speaker says when it lands: the summary, and whether the text they asked for went. */
export function readyText(topic: string, summary: string, texted: Texted): string {
  const delivery = texted.sent
    ? " I've texted you the full report."
    : texted.why
      ? ` I couldn't text you the full report: ${texted.why}`
      : "";
  return `Your research on ${topicPhrase(topic)} is ready. ${summary}${delivery}`;
}

/** Opening words lowered mid-sentence; anything else may be a name. */
const OPENERS =
  /^(The|A|An|Latest|Recent|New|Best|Top|How|What|Which|Whether|Why|When|Where|Who|My|Our|Some|Any|All|Cheapest|Good)\b/;

/** Longest a topic is said in "your research on …": the summary carries the rest. */
const MAX_TOPIC_SPOKEN = 70;

/**
 * The topic as it fits "your research on …". It is their request in their words, so it
 * often starts with a command: "Your research on Summarize the latest arXiv papers on
 * speech AI, including links to the full papers is ready" (production, 2026-12-02), which
 * gemma reads out as written. So: no leading command, no end punctuation, a short length.
 */
export function topicPhrase(topic: string): string {
  let t = topic
    .trim()
    .replace(/^(please\s+|can you\s+|could you\s+)+/i, "")
    .replace(
      /^(do (some |a )?(deep )?research on|research|look into|look up|find out about|find out|find|summari[sz]e|compare|investigate|dig into|tell me about|figure out|learn about)\s+/i,
      "",
    )
    .replace(/[.!?\s]+$/, "");
  if (t.length > MAX_TOPIC_SPOKEN) {
    const cut = t.slice(0, MAX_TOPIC_SPOKEN);
    const clause = cut.search(/,[^,]*$/);
    t = (clause > 20 ? cut.slice(0, clause) : cut.replace(/\s+\S*$/, "")).trim();
  }
  // "the latest papers" mid-sentence, but "Lisbon" and "AI agents" keep their capitals: only
  // an opening word that is never a name is lowered.
  return OPENERS.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t || topic;
}
