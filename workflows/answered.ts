import type { SpeakerGuardrail } from "@alexkroman1/aai";

// A subagent that spends its step budget on tool calls can end with an empty final
// message: production's artifact writer did, twice, after a search-heavy request, and
// the run failed with "The writer wrote nothing." A guardrail sends it back with the
// tool results it already paid for, told to answer now, instead of a whole new run.

/** Rejects an empty final message with `complaint`; accepts anything else. */
export function answered(complaint: string): SpeakerGuardrail {
  return ({ text }) => (text.trim() ? true : complaint);
}
