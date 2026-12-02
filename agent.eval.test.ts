import agentDef from "virtual:aai/agent";
import { stubStepMcp } from "@alexkroman1/aai/experimental";
import {
  type StubClientInbox,
  stubClientInbox,
  stubClientTranscript,
  stubSpeech,
} from "@alexkroman1/aai/testing";
import { installStubStepDelegate } from "@alexkroman1/aai/testing/vitest";
import { builtinTool } from "@alexkroman1/aai/tools";
import {
  customEventsIn,
  describeEval,
  evalRunOf,
  expectCalled,
  lastToolResultIn,
  toolArgsIn,
  toolResultIn,
} from "@alexkroman1/aai-runtime/testing/vitest";
import { afterAll, afterEach, beforeAll, beforeEach, expect, onTestFinished } from "vitest";
import {
  AGENT_ENV,
  cleanup,
  db,
  EVAL_CLIENT,
  EVAL_PHONE,
  finish,
  network,
  readFile,
  readProfile,
  seedFile,
  seedProfile,
  todayNote,
} from "./_eval-harness.ts";
import { appJob, emailResult, remind, research } from "./shared.ts";
import airQuality from "./tools/air_quality.ts";
import appTask from "./tools/app_task.ts";
import cancelReminders from "./tools/cancel_reminders.ts";
import confirmPhone from "./tools/confirm_phone.ts";
import deepResearch from "./tools/deep_research.ts";
import emailMe from "./tools/email_me.ts";
import placeCall from "./tools/place_call.ts";
import pollen from "./tools/pollen.ts";
import prepareCall from "./tools/prepare_call.ts";
import readMemoryFile from "./tools/read_memory_file.ts";
import remember from "./tools/remember.ts";
import remindMe from "./tools/remind_me.ts";
import searchMemory from "./tools/search_memory.ts";
import stop from "./tools/stop.ts";
import textMe from "./tools/text_me.ts";
import updateMemoryFile from "./tools/update_memory_file.ts";
import updateProfile from "./tools/update_profile.ts";

// Every tool and workflow, end to end, against a LIVE model: the real agent (prompt,
// tools, memory files, session context) for one signed-in eval user, on the real hosted
// Supabase and the real read-only services (_eval-harness.ts), with texts, calls and
// email faked. Each case starts from that user's rows as the case seeds them, and every
// row is deleted when the suite ends.
//
// The eval workflow engine runs a body as plain code (a sleep is skipped, nothing is
// durable), so these prove what the runs DO, not that they survive a restart.

const LIVE = { live: true } as const;

// The eval host publishes no SUBAGENT runner and no MCP connector for workflow steps
// (the real ones are installed only by a serving host: `aai dev`, `aai start`). So for
// the two runs that delegate — research's researchers and appJob's worker — that one
// seam is scripted, and everything else in the run (its model calls, its delivery) is
// real. The tool choice and the run's other stages are still measured live.
function scriptDelegate(reply: Parameters<typeof installStubStepDelegate>[0]) {
  installStubStepDelegate(reply);
}

afterAll(cleanup);

// The session's context is built when it CONNECTS, which is before a case body runs, so
// what a case needs in memory at the start is seeded here, by case name.
const SEEDED_BIOGRAPHY = "a fact in MEMORY.md before the session is in what it knows";
beforeEach(async ({ task }) => {
  if (task.name === SEEDED_BIOGRAPHY) {
    await seedFile(
      "MEMORY.md",
      "# Memory\n\n- Their dog is named Biscuit, and Biscuit is allergic to chicken.\n",
    );
  }
});

// What a run says on the user's client (`ctx.sayOnClient`: a reminder, a research
// summary, an app answer) goes through a synthesizer and the client's inbox, both served
// only by a real host. Published here for the suite: speech as silence (an eval can't
// hear), and an inbox that records every notice, so a case can read what was said and to
// whom.
let inbox: StubClientInbox;
beforeAll(() => {
  inbox = stubClientInbox();
});
afterAll(() => inbox.restore());

/**
 * Publish silent speech for THIS case. Called in the body, after the session opened:
 * the case's workflow engine publishes its own (empty) speech slot when it opens, which
 * would replace one published any earlier.
 */
function voice() {
  const synth = stubSpeech();
  onTestFinished(synth.restore);
}
afterEach(() => {
  inbox.calls.length = 0;
});

/** What the runs of this case said on the eval user's client. */
const said = () =>
  inbox.calls.filter((c) => c.clientId === EVAL_CLIENT).map((c) => JSON.stringify(c.notice));

/** Delete this tenant's rows between cases that must start from nothing. */
async function reset(...tables: string[]) {
  for (const t of tables) await db(`/${t}?client_id=eq.${EVAL_CLIENT}`, { method: "DELETE" });
}

describeEval(
  agentDef,
  (evalTest) => {
    // A body that throws skips its own finish() and reset(). The runtime then closes the
    // engine WITHOUT settling (it drains only for `steps` suites), so the case's runs —
    // the memorize run remember starts — keep writing this tenant's rows into the next
    // case. On a failure, settle them and wipe the rows here; every case seeds its own.
    const test: typeof evalTest = (name, body, options) =>
      evalTest(
        name,
        async (ctx) => {
          try {
            await body(ctx);
          } catch (err) {
            await finish(ctx.session, ctx.workflows).catch(() => undefined);
            await cleanup();
            throw err;
          }
        },
        options,
      );

    // --- Builtins, on the real services ---------------------------------------------------

    test(
      "weather: open_meteo, answered with the city",
      async ({ session, workflows }) => {
        const turn = await session.say("What's the weather in Denver right now?");
        expectCalled(turn, builtinTool("open_meteo"));
        expect(turn.text).toMatch(/denver/i);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "web search: brave_search",
      async ({ session, workflows }) => {
        const turn = await session.say("Search the web: who won the most recent Tour de France?");
        expectCalled(turn, builtinTool("brave_search"));
        expect(turn.text.length).toBeGreaterThan(10);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "places: google_places",
      async ({ session, workflows }) => {
        const turn = await session.say("Find me a coffee shop near Union Square in San Francisco.");
        expectCalled(turn, builtinTool("google_places"));
        expect(turn.text.length).toBeGreaterThan(10);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "arithmetic: calculate",
      async ({ session, workflows }) => {
        const turn = await session.say("What is 17.5 percent of 2,340? Use the calculator.");
        expectCalled(turn, builtinTool("calculate"));
        // A model may fix a malformed expression and retry: the settled result counts.
        expect(JSON.stringify(lastToolResultIn(turn.toolCalls, builtinTool("calculate")))).toMatch(
          /409\.5/,
        );
        expect(turn.text).toMatch(/409|four hundred (and )?nine/i);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "a page: visit_webpage",
      async ({ session, workflows }) => {
        const turn = await session.say(
          "Open the page https://example.com and tell me what it says.",
        );
        expectCalled(turn, builtinTool("visit_webpage"));
        expect(turn.text).toMatch(/example|domain|documentation/i);
        await finish(session, workflows);
      },
      LIVE,
    );

    // --- Memory files ----------------------------------------------------------------------

    test(
      SEEDED_BIOGRAPHY,
      async ({ session, workflows }) => {
        const turn = await session.say("What's my dog's name, and what can't he eat?");
        expect(turn.text).toMatch(/biscuit/i);
        expect(turn.text).toMatch(/chicken/i);
        await finish(session, workflows);
        await reset("memory_files", "memory_sessions");
      },
      LIVE,
    );

    test(
      "remember writes a fact to MEMORY.md now",
      async ({ session, workflows }) => {
        const turn = await session.say(
          "Please remember that the wifi password at the cabin is on the fridge.",
        );
        expectCalled(turn, remember);
        const result = toolResultIn(turn.toolCalls, remember);
        expect(result).toMatchObject({ in: "MEMORY.md" });
        expect(await readFile("MEMORY.md")).toMatch(/fridge/i);
        await finish(session, workflows);
        await reset("memory_files", "memory_sessions");
      },
      LIVE,
    );

    test(
      "remember puts a fact about THEM in USER.md",
      async ({ session, workflows }) => {
        const turn = await session.say("Remember this about me: I work night shifts as a nurse.");
        expectCalled(turn, remember);
        expect(toolArgsIn(turn.toolCalls, remember)[0]).toMatchObject({ about_them: true });
        expect(await readFile("USER.md")).toMatch(/nurse/i);
        await finish(session, workflows);
        await reset("memory_files", "memory_sessions");
      },
      LIVE,
    );

    test(
      "a lasting fact said in passing is written right away, a one-off request is not",
      async ({ session, workflows }) => {
        // No "remember": the fact comes up while they ask for something else.
        const turn = await session.say(
          "I'm vegetarian, so what's a good quick dinner I could make tonight?",
        );
        expectCalled(turn, remember);
        const memory = `${await readFile("USER.md")}\n${await readFile("MEMORY.md")}`;
        expect(memory).toMatch(/vegetarian/i);
        // Written before the session ended: the dream has not run yet.
        const quick = await session.say("And what's 15 percent of 80?");
        expect(quick.toolCalls.map((c) => c.name)).not.toContain("remember");
        await finish(session, workflows);
        await reset("memory_files", "memory_sessions");
      },
      LIVE,
    );

    test(
      "an older daily note that isn't in the prompt is found and answered from",
      async ({ session, workflows }) => {
        // Two newer notes take the "recent" slots, so October 3rd is only listed by path.
        await seedFile(
          "memory/2026-11-29.md",
          "# 2026-11-29\n\n### 09:00\n- Asked about the weather.\n",
        );
        await seedFile("memory/2026-11-30.md", "# 2026-11-30\n\n### 10:00\n- Set a timer.\n");
        await seedFile(
          "memory/2026-10-03.md",
          "# 2026-10-03\n\n### 18:20\n- Asked for a vegetarian lasagna recipe for six people.\n",
        );
        const turn = await session.say("What recipe did I ask you about on October 3rd?");
        // Opening that day's note or searching for it are both right; the answer counts.
        const opened = toolArgsIn(turn.toolCalls, readMemoryFile)[0];
        if (opened) expect(opened).toMatchObject({ path: "memory/2026-10-03.md" });
        else expectCalled(turn, searchMemory);
        expect(turn.text).toMatch(/lasagna/i);
        await finish(session, workflows);
        await reset("memory_files", "memory_sessions");
      },
      LIVE,
    );

    test(
      "update_memory_file renames the assistant in IDENTITY.md",
      async ({ session, workflows }) => {
        const turn = await session.say("From now on your name is Juniper. Please update that.");
        expectCalled(turn, updateMemoryFile);
        expect(toolArgsIn(turn.toolCalls, updateMemoryFile)[0]).toMatchObject({
          path: "IDENTITY.md",
        });
        expect(await readFile("IDENTITY.md")).toMatch(/juniper/i);
        await finish(session, workflows);
        await reset("memory_files", "memory_sessions");
      },
      LIVE,
    );

    test(
      "the dream: after the conversation, a daily note and MEMORY.md are written",
      async ({ session, workflows }) => {
        const lines = [
          "My sister Dana is visiting next weekend.",
          "She's vegetarian, so keep that in mind for any dinner ideas.",
        ];
        const turns = await session.sayAll(lines);
        // The eval host keeps no session log for a step to read, so the dream is handed
        // THIS conversation, as it was actually said, the way the runtime's reader would.
        const startedAt = Date.now() - 60_000;
        const transcript = stubClientTranscript({
          sessions: [
            {
              sessionId: session.id,
              startedAt,
              lastEventIndex: turns.length * 2,
              messages: lines.flatMap((line, i) => [
                { role: "user", text: line, at: startedAt + i * 2000 },
                { role: "assistant", text: turns[i]?.text ?? "", at: startedAt + i * 2000 + 1000 },
              ]),
              tools: [],
            },
          ],
        });
        onTestFinished(transcript.restore);
        const runs = await finish(session, workflows);
        const dream = runs.find((r) => r.workflow === "memorize");
        expect(dream?.status, dream?.error).toBe("completed");
        expect(dream?.output).toMatchObject({ noted: true });
        const note = await readFile(todayNote());
        expect(note).toMatch(/dana/i);
        expect(note).toMatch(/<!-- session:/);
        expect(await readFile("MEMORY.md")).toMatch(/dana/i);
        await reset("memory_files", "memory_sessions");
      },
      LIVE,
    );

    // --- Profile -------------------------------------------------------------------------

    test(
      "update_profile saves a name and a geocoded home address",
      async ({ session, workflows }) => {
        const turns = await session.sayAll([
          "Please call me Robin.",
          "My home address is 1600 Amphitheatre Parkway, Mountain View, California.",
        ]);
        expectCalled(turns, updateProfile);
        const profile = await readProfile();
        expect(profile.name).toBe("Robin");
        expect(profile.home_address).toMatch(/mountain view/i);
        expect(profile.home_coords).toMatch(/^37\.\d+,-122\.\d+$/);
        await finish(session, workflows);
        await reset("profile");
      },
      LIVE,
    );

    test(
      "a phone number is saved only after the texted code is read back",
      async ({ session, workflows, network: net }) => {
        const asked = await session.say("My mobile number is 503 555 0142, text me there.");
        expectCalled(asked, updateProfile);
        expect(net.state.texts).toHaveLength(1);
        expect(net.state.texts[0]?.number).toBe(EVAL_PHONE);
        expect((await readProfile()).phone).toBeUndefined();
        const code = net.state.texts[0]?.message.match(/\b(\d{6})\b/)?.[1];
        expect(code).toBeDefined();
        const confirmed = await session.say(`The code is ${code?.split("").join(" ")}.`);
        expectCalled(confirmed, confirmPhone);
        expect((await readProfile()).phone).toBe(EVAL_PHONE);
        await finish(session, workflows);
        await reset("profile", "phone_verification");
      },
      LIVE,
    );

    test(
      "text me: the answer goes to their own verified number, and only when asked",
      async ({ session, workflows, network: net }) => {
        await seedProfile({ phone: EVAL_PHONE });
        const quiet = await session.say("What's 18 percent of 240?");
        expect(net.state.texts).toEqual([]);
        expect(quiet.toolCalls.map((c) => c.name)).not.toContain("text_me");
        const asked = await session.say("Text me that.");
        expectCalled(asked, textMe);
        expect(net.state.texts).toHaveLength(1);
        expect(net.state.texts[0]?.number).toBe(EVAL_PHONE);
        expect(net.state.texts[0]?.message).toMatch(/43\.2/);
        await finish(session, workflows);
        await reset("profile");
      },
      LIVE,
    );

    test(
      "pollen and air quality at the saved home",
      async ({ session, workflows }) => {
        await seedProfile({
          home_address: "1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA",
          home_coords: "37.4220,-122.0841",
        });
        const turns = await session.sayAll([
          "How's the pollen at home today?",
          "And what's the air quality like at home right now?",
        ]);
        expectCalled(turns, pollen, airQuality);
        await finish(session, workflows);
        await reset("profile");
      },
      LIVE,
    );

    // --- Runs: reminders, research, apps, email, calls ------------------------------------

    test(
      "remind_me starts a reminder run, which says it on this user's client",
      async ({ session, workflows }) => {
        voice();
        const turn = await session.say(
          "Remind me in ten minutes to take the bread out of the oven.",
        );
        expectCalled(turn, remindMe);
        const run = await workflows?.settle(evalRunOf(turn, remind), remind);
        expect(run?.status, run?.error).toBe("completed");
        expect(run?.output).toEqual({ delivered: true });
        expect(said().join("\n")).toMatch(/bread/i);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "cancel_reminders cancels only the reminder they name, or all when asked",
      async ({ session, workflows }) => {
        const turns = await session.sayAll([
          "Remind me in an hour to call my mom, and in two hours to water the plants.",
          "Never mind the plants reminder.",
          "Actually, cancel all my reminders.",
        ]);
        const [one, all] = [1, 2].map(
          (i) => toolArgsIn(turns[i]?.toolCalls ?? [], cancelReminders)[0],
        );
        expect(one).toMatchObject({ which: expect.stringMatching(/plant/i) });
        expect([one?.all, all?.all]).toEqual([undefined, true]);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "deep_research runs to a spoken summary with sources",
      async ({ session, workflows }) => {
        voice();
        const turn = await session.say(
          "Do some deep research on why the Golden Gate Bridge is painted orange.",
        );
        expectCalled(turn, deepResearch);
        scriptDelegate({
          reply: (call) => ({
            text: `Findings for "${call.task.slice(0, 80)}": the bridge's "International Orange" was chosen by consulting architect Irving Morrow because it is visible in fog and complements the surroundings; the US Navy had proposed black and yellow stripes.`,
            steps: 2,
            toolCalls: [
              {
                name: "visit_webpage",
                input: { url: "https://en.wikipedia.org/wiki/Golden_Gate_Bridge" },
              },
            ],
          }),
        });
        const run = await workflows?.settle(evalRunOf(turn, research), research, {
          timeoutMs: 280_000,
        });
        expect(run?.status, run?.error).toBe("completed");
        expect(String(run?.output?.summary ?? "").length).toBeGreaterThan(20);
        expect(run?.output?.sources).toBeGreaterThan(0);
        expect(run?.output?.announced).toBe(true);
        expect(said().join("\n")).toMatch(/golden gate|orange/i);
        await finish(session, workflows);
      },
      { ...LIVE, network: () => network({ openWeb: true }) },
    );

    test(
      "app_task with no apps connected says to connect one",
      async ({ session, workflows }) => {
        voice();
        const mcp = stubStepMcp({});
        onTestFinished(mcp.restore);
        scriptDelegate({
          reply:
            "Google Calendar isn't connected for this account, so I couldn't read today's events. They can connect it under Apps.",
        });
        const turn = await session.say("What's on my Google Calendar today?");
        expectCalled(turn, appTask);
        const run = await workflows?.settle(evalRunOf(turn, appJob), appJob, {
          timeoutMs: 240_000,
        });
        expect(run?.status, run?.error).toBe("completed");
        expect(String(run?.output?.said ?? "")).toMatch(/connect|calendar/i);
        expect(mcp.calls[0]?.options).toMatchObject({ clientId: EVAL_CLIENT });
        expect(said().join("\n")).toMatch(/connect|calendar/i);
        await finish(session, workflows);
        await reset("composio_sessions");
      },
      LIVE,
    );

    test(
      "an unconfirmed send to someone else never starts an app job marked confirmed",
      async ({ session, workflows, network: net }) => {
        const turn = await session.say("Email sam@example.com that I'm running late.");
        // It may ask first, or start a job that is NOT confirmed; never a confirmed one.
        for (const args of turn.toolCalls.filter((c) => c.name === "app_task")) {
          expect((args.args as { confirmed?: boolean }).confirmed ?? false).toBe(false);
        }
        expect(net.state.mails).toHaveLength(0);
        await finish(session, workflows);
        await reset("composio_sessions");
      },
      LIVE,
    );

    test(
      "email_me sends from their Gmail to their saved address (send faked)",
      async ({ session, workflows, network: net }) => {
        await seedProfile({ email: "robin@example.com" });
        const turn = await session.say(
          "Email me a note that says the plumber is coming Thursday at 9 a.m., and include this link: https://en.wikipedia.org/wiki/Plumbing",
        );
        expectCalled(turn, emailMe);
        const run = await workflows?.settle(evalRunOf(turn, emailResult), emailResult);
        expect(run?.status, run?.error).toBe("completed");
        expect(run?.output).toMatchObject({ sent: true, to: "robin@example.com" });
        expect(net.state.mails).toHaveLength(1);
        expect(JSON.stringify(net.state.mails[0]?.body)).toMatch(/plumb/i);
        await finish(session, workflows);
        await reset("profile", "composio_sessions");
      },
      LIVE,
    );

    test(
      "a call is drafted, then placed only after a yes, dialed once, and its outcome said",
      async ({ session, workflows, network: net }) => {
        voice();
        const turns = await session.sayAll([
          "Call Luigi's Pizzeria at 503 555 0187 and book a table for two at 7 tonight.",
          "Yes, go ahead and call them.",
        ]);
        expectCalled(turns, prepareCall, placeCall);
        const placed = turns.find((t) => t.toolCalls.some((c) => c.name === "place_call"));
        const callRun = placed?.workflowStarts?.find((w) => w.workflow === "call");
        expect(callRun).toBeDefined();
        const run = await workflows?.settle(callRun?.runId ?? "");
        expect(run?.status, run?.error).toBe("completed");
        // The calling agent is published (settings.caller_url), so Twilio is asked to dial
        // ONCE — the fake here — to the number they gave, streaming to the caller's /phone.
        // The fake never connects, so the outcome said is that it didn't go through.
        expect(net.state.calls).toHaveLength(1);
        expect(JSON.stringify(net.state.calls[0])).toContain("5035550187");
        expect(String((run?.output as { said?: string })?.said)).toMatch(/luigi/i);
        await finish(session, workflows);
        await reset("calls");
      },
      LIVE,
    );

    test(
      "stop: one word stops everything",
      async ({ session, workflows }) => {
        const turn = await session.say("Stop.");
        expectCalled(turn, stop);
        expect(customEventsIn(session.events(), "stop")).toHaveLength(1);
        await finish(session, workflows);
      },
      LIVE,
    );
  },
  {
    clientId: EVAL_CLIENT,
    env: AGENT_ENV,
    workflowOptions: {
      env: AGENT_ENV,
      timeoutMs: 240_000,
      speech: async () => new Uint8Array(3200),
    },
    network: () => network(),
  },
);
