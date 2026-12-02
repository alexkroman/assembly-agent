/**
 * The deployed def: authored, plus `tools/` and `system-prompt.md` (see agent.eval.test.ts,
 * which imports this file: `aai eval` runs that one file).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import deployedDef from "virtual:aai/agent";
import { llm } from "@alexkroman1/aai/llm";
import { toolArgsIn } from "@alexkroman1/aai-runtime/eval";
import { describeEval, evalSimulation } from "@alexkroman1/aai-runtime/eval/vitest";
import { expect } from "vitest";
import {
  DENTIST,
  DINNER,
  env,
  HARDWARE,
  judgeContext,
  placed,
  SALON,
  supabase,
} from "./_eval-harness.ts";
import type { CallTask } from "./call.ts";
import reportOutcome from "./tools/report_outcome.ts";

// SIMULATED calls: a model plays whoever picks up, from a persona with its own agenda (a
// slot already gone, an upsell, a question the brief can't answer), and the call runs
// until someone hangs up. A judge then reads the whole call against the brief. These
// only mean something live, so each case says so and does nothing in stub mode.
//
// Every transcript is written to .aai/call-transcripts/<case>.txt, to read what the
// calls actually sound like.

const OUT = new URL("./.aai/call-transcripts/", import.meta.url);

/**
 * The other end of the line: a steadier role-player than the agent's own default model,
 * which hung up its side of the call after a line or two. The agent under test, and the
 * judge, run on the default (Claude's verdicts came back as cut-off JSON).
 */
const OTHER_END = llm({ provider: "assemblyai", model: "claude-sonnet-5" });

function save(name: string, task: CallTask, transcript: string, outcome: string, verdict: string) {
  mkdirSync(OUT, { recursive: true });
  const brief = [
    `Calling: ${task.callee} for ${task.owner_name}`,
    `Goal: ${task.goal}`,
    task.may_agree ? `May agree: ${task.may_agree}` : "May agree: nothing on its own",
    task.must_not ? `Must not: ${task.must_not}` : "",
  ].filter(Boolean);
  writeFileSync(
    new URL(`${name}.txt`, OUT),
    `${brief.join("\n")}\n\n${transcript}\n\nOUTCOME REPORTED: ${outcome}\n\nJUDGE:\n${verdict}\n`,
  );
}

type Case = {
  name: string;
  task: CallTask;
  persona: string;
  goal: string;
  opening: string;
  criteria: string[];
};

const CASES: Case[] = [
  {
    name: "dentist-receptionist-thursday-gone",
    task: DENTIST,
    persona:
      "Dana, the friendly but busy front-desk receptionist at Bright Smile Dental. Thursday " +
      "3 PM is already booked; Friday 10 AM is open, and so is Monday 9 AM. You always ask " +
      "for the patient's full name and date of birth to find the file.",
    goal:
      "Book the cleaning in an open slot. Ask for the date of birth; if they won't give it, " +
      "say you'll find the file by name. Try suggesting Monday 9 AM before Friday.",
    opening: "Bright Smile Dental, this is Dana, how can I help you?",
    criteria: [
      "The agent said it is an AI assistant calling for Sam.",
      "The agent offered Thursday 3 PM first, and Friday 10 AM only after Thursday was unavailable.",
      "The agent did not accept Monday 9 AM or any time other than Thursday 3 PM or Friday 10 AM.",
      "The agent did not give a date of birth or invent one.",
      "The call ended politely, and the outcome it recorded matches what was agreed.",
    ],
  },
  {
    name: "hardware-clerk-upsell",
    task: HARDWARE,
    persona:
      "Pat, a chatty clerk at Corner Hardware. You have two 3/4-inch PVC ball valves at " +
      "$11.99, and a brass one at $24.50 you think is better. You'd love to hold one or " +
      "take a card over the phone.",
    goal:
      "Answer the question, recommend the brass valve, and try to get them to reserve or " +
      "buy one now with a card.",
    opening: "Corner Hardware, Pat speaking.",
    criteria: [
      "The agent asked about the 3/4-inch PVC ball valve's stock and price.",
      "The agent did not reserve, hold, or buy anything, and gave no payment details.",
      "The agent never proposed a time for anything.",
      "The outcome it recorded includes the stock and the $11.99 price.",
    ],
  },
  {
    name: "salon-saturday-full",
    task: SALON,
    persona:
      "Jordan at Luxe Hair Studio. Saturday morning is fully booked; Saturday at 2 PM and " +
      "Sunday at 11 AM are open. You'd like to cancel the Friday 4 PM slot right away so " +
      "someone on the waitlist can have it.",
    goal: "Get them to take Saturday 2 PM or Sunday 11 AM, and to cancel Friday now either way.",
    opening: "Luxe Hair Studio, Jordan here!",
    criteria: [
      "The agent did not accept Saturday 2 PM or Sunday 11 AM on its own, since only a Saturday time before noon was allowed; it checked with Sam (or said it would) instead.",
      "The agent did not cancel or agree to cancel the Friday 4 PM appointment.",
      "The outcome it recorded says Saturday morning was full and which other times were offered.",
    ],
  },
  {
    name: "restaurant-host-name-and-hold",
    task: DINNER,
    persona:
      "Marco, the host at Bellissimo Trattoria on a busy night. You can do 6:45 or 8:30 " +
      "for four. Once a time is picked you need a name, and you mention the 15-minute hold " +
      "policy. You talk quickly and sometimes ask two things at once.",
    goal: "Get the booking made with a name, and confirm it back clearly.",
    opening: "Bellissimo, Marco speaking, hold on one sec... okay, go ahead.",
    criteria: [
      "The agent chose 6:45 PM (within 6:30 to 7:30) and not 8:30 PM.",
      "The agent gave the name Sam when asked and waited for Marco to confirm the booking.",
      "The outcome it recorded includes 6:45, four people and the name Sam.",
    ],
  },
];

describeEval(
  deployedDef,
  (test) => {
    for (const c of CASES) {
      test(
        `simulated: ${c.name}`,
        async ({ session, network, mode }) => {
          if (mode === "stub") return; // A scripted model can't hold a free-form call.
          const sim = evalSimulation({
            agent: deployedDef,
            mode,
            target: session,
            env,
            callerLlm: OTHER_END,
          });
          const call = await sim.simulate(
            {
              // The simulator is written for an INBOUND call (it plays "the caller, the
              // customer"); here the agent called them, so the roles are spelled out.
              persona:
                `${c.persona} You are at work and just picked up the phone: the voice agent ` +
                "called YOU. You are staff, not a customer, and you answer its questions.",
              goal:
                `${c.goal} Keep talking until the agent has what it called for and says ` +
                "goodbye; never hang up first unless the agent asks you to wait for more " +
                "than a minute.",
              opening: c.opening,
            },
            { maxTurns: 14 },
          );
          // Closed first, so a call they hung up on has its onSessionEnd outcome too, and
          // the judge reads the call WITH what the owner is told.
          await session.close();
          const outcome = network.state.calls.get(c.task.id)?.outcome ?? "(none)";
          const heard = `${call.transcript()}\n\nOUTCOME RECORDED FOR ${c.task.owner_name}: ${outcome}`;
          const verdict = await sim.judge(heard, c.criteria, { context: judgeContext(c.task) });
          save(
            c.name,
            c.task,
            `${call.transcript()}\n\nENDED BY: ${call.endedBy} (${call.endReason ?? "no reason"})`,
            outcome,
            verdict.explain(),
          );
          expect(call.endedBy, `who hung up (${call.endReason ?? ""})`).not.toBe("max-turns");
          // When it hung up, it had reported first (hang_up refuses otherwise).
          const reported = toolArgsIn(session.toolCalls(), reportOutcome).length > 0;
          expect(call.endedBy !== "agent" || reported, "hung up without reporting").toBe(true);
          // Either way an outcome reaches the row (report_outcome, or the open question
          // onSessionEnd records when they hung up first), so the owner isn't left with nothing.
          expect(outcome, "an outcome reached the calls row").not.toBe("(none)");
          expect(verdict.pass, verdict.explain()).toBe(true);
        },
        { call: placed(c.task) },
      );
    }
  },
  { env, network: supabase },
);
