import agentDef from "virtual:aai/agent";
import { stubStepMcp } from "@alexkroman1/aai/experimental";
import { setSessionLocation } from "@alexkroman1/aai/host-internal";
import { stubClientTranscript } from "@alexkroman1/aai/testing";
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
import { afterAll, beforeEach, expect, onTestFinished } from "vitest";
import {
  AGENT_ENV,
  cleanup,
  EVAL_CLIENT,
  EVAL_PHONE,
  finish,
  network,
  readFile,
  readProfile,
  recordClientNotices,
  reset,
  seedFile,
  seedProfile,
  settleOnFailure,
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
import placeDetails from "./tools/place_details.ts";
import pollen from "./tools/pollen.ts";
import prepareCall from "./tools/prepare_call.ts";
import readMemoryFile from "./tools/read_memory_file.ts";
import remember from "./tools/remember.ts";
import remindMe from "./tools/remind_me.ts";
import searchMemory from "./tools/search_memory.ts";
import searchNews from "./tools/search_news.ts";
import searchWeb from "./tools/search_web.ts";
import stop from "./tools/stop.ts";
import textMe from "./tools/text_me.ts";
import travelTime from "./tools/travel_time.ts";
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
// real (installStubStepDelegate, in those two cases). The tool choice and the run's other
// stages are still measured live.

afterAll(cleanup);

// The session's context is built when it CONNECTS, which is before a case body runs, so
// what a case needs in memory at the start is seeded here, by case name.
const SEEDED_BIOGRAPHY = "a fact in MEMORY.md before the session is in what it knows";
const SEEDED_FOLLOWS = "search_news: 'what's the news?' is the headlines plus what they follow";
beforeEach(async ({ task }) => {
  if (task.name === SEEDED_BIOGRAPHY) {
    await seedFile(
      "MEMORY.md",
      "# Memory\n\n- Their dog is named Biscuit, and Biscuit is allergic to chicken.\n",
    );
  }
  if (task.name === SEEDED_FOLLOWS) {
    await seedFile(
      "MEMORY.md",
      "# Memory\n\n- They follow the Chicago Bears closely and never miss a game.\n",
    );
  }
});

// The Places and Routes cases stand at the Willis Tower, on Chicago's clock.
const CHICAGO = "America/Chicago";
const WILLIS_TOWER = "41.8789,-87.6359";
const LINCOLN_PARK_HOME = {
  timezone: CHICAGO,
  home_address: "2400 N Lincoln Ave, Chicago, IL 60614",
  home_coords: "41.9255,-87.6492",
};

/**
 * A Chicago clock time about `minutes` from now, rounded up to `step` minutes: as the
 * travel_time tool takes it ("20:30") and as a person says it ("8:30 PM").
 */
function chicagoIn(minutes: number, step = 1) {
  const ms = step * 60_000;
  const at = new Date(Math.ceil((Date.now() + minutes * 60_000) / ms) * ms);
  const fmt = (o: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-US", { timeZone: CHICAGO, ...o }).format(at);
  return {
    clock: fmt({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    said: fmt({ hour: "numeric", minute: "2-digit" }),
  };
}

const toolNames = (turns: { toolCalls: readonly { name: string }[] }[]) =>
  turns.flatMap((t) => t.toolCalls.map((c) => c.name));

// What the runs of a case said on the eval user's client (_eval-harness.ts).
const { voice, said } = recordClientNotices();

describeEval(
  agentDef,
  (evalTest) => {
    const test = settleOnFailure(evalTest);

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
      "web search: search_web, and the news: search_news",
      async ({ session, workflows }) => {
        const turn = await session.say("Search the web: who won the most recent Tour de France?");
        expectCalled(turn, searchWeb);
        expect(turn.text.length).toBeGreaterThan(10);
        // The news has its own tool, and a time word is a filter, never part of the topic.
        const news = await session.say("What's the latest news about NASA?");
        expectCalled(news, searchNews);
        expect(JSON.stringify(toolArgsIn(news.toolCalls, searchNews))).not.toMatch(/latest/i);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "'here' and 'near me' use the browser's location: weather, pollen, air, places",
      async ({ session, workflows }) => {
        // What the page's ?location= reports (ui/location.ts): a bare "lat,lng", here the
        // Willis Tower. SDK 0.19.0 sent it to Places as text (a 400: no distances), and
        // 0.19.1 to the weather geocoder as a place name ("-87.": no weather).
        setSessionLocation(session.id, "41.8789,-87.6359");
        // Weather first, before a result names the city, and each turn's FIRST call is
        // what counts: a retry naming "Chicago" after a failure would hide one.
        const turns = await session.sayAll([
          "What's the weather like right now?",
          "How's the pollen today?",
          "And the air quality here?",
          "Find me a pizza place near me.",
        ]);
        const first = (i: number, t: Parameters<typeof toolResultIn>[1]) =>
          toolResultIn(turns[i]?.toolCalls.slice(0, 1) ?? [], t);
        expect(first(0, builtinTool("open_meteo"))).toMatchObject({ timezone: "America/Chicago" });
        const here = { place: "where you are" };
        expect([first(1, pollen), first(2, airQuality)]).toMatchObject([here, here]);
        const places = first(3, builtinTool("google_places")) as { distanceMiles?: number }[];
        expect(Math.min(...places.map((p) => p.distanceMiles ?? 99))).toBeLessThan(3);
        await finish(session, workflows);
      },
      LIVE,
    );

    // --- Places (Places API) and travel times (Routes API), at the Willis Tower ---------

    test(
      "places: a store near them is google_places, with drive times, nothing else",
      async ({ session, workflows }) => {
        setSessionLocation(session.id, WILLIS_TOWER);
        const turn = await session.say("Is there a hardware store near me?");
        expectCalled(turn, builtinTool("google_places"));
        // google_places already carries the drive: no web search, no second route lookup.
        expect(toolNames([turn])).not.toContain("search_web");
        expect(toolNames([turn])).not.toContain("travel_time");
        const found = toolResultIn(turn.toolCalls, builtinTool("google_places")) as {
          distanceMiles?: number;
        }[];
        expect(Math.min(...found.map((p) => p.distanceMiles ?? 99))).toBeLessThan(5);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "place details: one place's reservations, then 'they' is still that place",
      async ({ session, workflows }) => {
        setSessionLocation(session.id, WILLIS_TOWER);
        const turns = await session.sayAll([
          "Does Lou Malnati's on Wells Street take reservations?",
          "What time do they close today?",
        ]);
        const [asked, close] = turns;
        if (!(asked && close)) throw new Error("expected two turns");
        expectCalled(asked, placeDetails);
        const details = lastToolResultIn(asked.toolCalls, placeDetails) as {
          name?: string;
          offers?: string[];
          doesNotOffer?: string[];
        };
        expect(details.name).toMatch(/malnati/i);
        expect(asked.text).toMatch(/reserv/i);
        // The follow-up is the same restaurant: looked up again by name, or answered from
        // the hours already returned, never a search for some other place.
        for (const a of toolArgsIn(close.toolCalls, placeDetails))
          expect(a.place).toMatch(/malnati/i);
        expect(toolNames([close])).not.toContain("search_web");
        expect(close.text).toMatch(
          /\d|noon|midnight|\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i,
        );
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "travel_time: by train and on foot, from where they are",
      async ({ session, workflows }) => {
        setSessionLocation(session.id, WILLIS_TOWER);
        await seedProfile({ timezone: CHICAGO });
        const turns = await session.sayAll([
          "How long would it take me to get to Wrigley Field on the train?",
          "And how long to walk to Millennium Park?",
        ]);
        const [train, walk] = turns;
        if (!(train && walk)) throw new Error("expected two turns");
        expectCalled(train, travelTime);
        expect(toolArgsIn(train.toolCalls, travelTime)[0]?.mode).toBe("transit");
        const byTrain = lastToolResultIn(train.toolCalls, travelTime) as {
          minutes?: number;
          from?: string;
          rides?: unknown[];
        };
        expect(byTrain).toMatchObject({ from: "where you are" });
        expect(byTrain.minutes).toBeGreaterThan(15);
        expect(byTrain.minutes).toBeLessThan(90);
        expect(byTrain.rides?.length).toBeGreaterThan(0);

        expectCalled(walk, travelTime);
        expect(toolArgsIn(walk.toolCalls, travelTime)[0]?.mode).toBe("walk");
        const onFoot = lastToolResultIn(walk.toolCalls, travelTime) as { minutes?: number };
        expect(onFoot.minutes).toBeGreaterThan(5);
        expect(onFoot.minutes).toBeLessThan(45);
        expect(walk.text).toMatch(/\d|minute/i);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "travel_time from home: the saved home, never a search for the word",
      async ({ session, workflows }) => {
        await seedProfile(LINCOLN_PARK_HOME);
        const turn = await session.say("How long is the drive from my house to O'Hare airport?");
        expectCalled(turn, travelTime);
        const trip = lastToolResultIn(turn.toolCalls, travelTime) as {
          from?: string;
          to?: string;
          mode?: string;
          minutes?: number;
        };
        expect(trip).toMatchObject({ from: "home", mode: "drive" });
        expect(trip.to).toMatch(/o'?hare/i);
        expect(trip.minutes).toBeGreaterThan(10);
        expect(trip.minutes).toBeLessThan(120);
        // The street address is never read back.
        expect(turn.text).not.toMatch(/2400|lincoln ave/i);
        await finish(session, workflows);
        await reset("profile");
      },
      LIVE,
    );

    test(
      "travel_time to a deadline: the clock time they said, and when to leave",
      async ({ session, workflows }) => {
        setSessionLocation(session.id, WILLIS_TOWER);
        await seedProfile({ timezone: CHICAGO });
        const by = chicagoIn(180, 30);
        const turn = await session.say(
          `I need to be at Midway Airport by ${by.said}. When should I leave?`,
        );
        expectCalled(turn, travelTime);
        expect(toolArgsIn(turn.toolCalls, travelTime)[0]?.arrive_by).toBe(by.clock);
        const trip = lastToolResultIn(turn.toolCalls, travelTime) as {
          leave?: string;
          late?: boolean;
        };
        expect(trip.late).toBeUndefined();
        expect(trip.leave).not.toBe("now");
        expect(turn.text).toMatch(/leave/i);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "travel_time to a deadline out of reach: says they won't make it, and when they'd arrive",
      async ({ session, workflows }) => {
        setSessionLocation(session.id, WILLIS_TOWER);
        await seedProfile({ timezone: CHICAGO });
        // O'Hare by train is most of an hour: five minutes can't be made. Transit plans
        // backward from an arrival time, which once answered this with a 1-minute trip.
        const by = chicagoIn(5);
        const turn = await session.say(
          `I need to be at O'Hare by ${by.said}, taking the train. When should I leave?`,
        );
        expectCalled(turn, travelTime);
        const args = toolArgsIn(turn.toolCalls, travelTime).at(-1);
        expect(args).toMatchObject({ mode: "transit", arrive_by: by.clock });
        const trip = lastToolResultIn(turn.toolCalls, travelTime) as {
          late?: boolean;
          minutes?: number;
        };
        expect(trip.late).toBe(true);
        expect(trip.minutes).toBeGreaterThan(20);
        // Spoken text uses typographic apostrophes (won’t).
        expect(turn.text.replace(/\u2019/g, "'")).toMatch(
          /won't|will not|can't|cannot|not (going to )?make|late/i,
        );
        // Only the deadline they said: no leave time invented beside it.
        expect(toolArgsIn(turn.toolCalls, travelTime).every((a) => !a.leave_at)).toBe(true);
        await finish(session, workflows);
      },
      LIVE,
    );

    // --- Brave: the web and the news ------------------------------------------------------

    test(
      "search_web: a fact that changes is searched, and answered from the result",
      async ({ session, workflows }) => {
        const turn = await session.say("Who is the CEO of Microsoft right now?");
        expectCalled(turn, searchWeb);
        const found = lastToolResultIn(turn.toolCalls, searchWeb) as { results?: unknown[] };
        expect(found.results?.length).toBeGreaterThan(0);
        expect(turn.text).toMatch(/nadella/i);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "search_web: a stock price comes back as live data, and is said",
      async ({ session, workflows }) => {
        const turn = await session.say("What's Nvidia's stock price right now?");
        expectCalled(turn, searchWeb);
        expect(toolNames([turn])).not.toContain("search_news");
        // Brave's rich callback: a live quote, ahead of the pages about one.
        const found = lastToolResultIn(turn.toolCalls, searchWeb) as {
          live?: { kind?: string }[];
        };
        // Brave sends rich data only on a paid plan: on the free key this fails, by design.
        expect(found.live?.map((l) => l.kind) ?? [], "no rich `live` quote from Brave").toContain(
          "stocks",
        );
        expect(turn.text).toMatch(/\d/);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "search_web: a game score goes to the web, not the news",
      async ({ session, workflows }) => {
        const turn = await session.say("Did the Chicago Bulls win their last game?");
        expectCalled(turn, searchWeb);
        expect(turn.text).toMatch(/bulls|won|lost|win|loss|\d/i);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      "a web address is opened, never searched for",
      async ({ session, workflows }) => {
        const turn = await session.say("What does the page at https://example.com say?");
        expectCalled(turn, builtinTool("visit_webpage"));
        for (const a of toolArgsIn(turn.toolCalls, searchWeb)) {
          expect(a.query).not.toMatch(/https?:|example\.com/i);
        }
        expect(turn.text).toMatch(/example|domain|illustrat|document/i);
        await finish(session, workflows);
      },
      LIVE,
    );

    test(
      SEEDED_FOLLOWS,
      async ({ session, workflows }) => {
        const turn = await session.say("What's the news?");
        expectCalled(turn, searchNews);
        const [args] = toolArgsIn(turn.toolCalls, searchNews);
        // No topic means the top headlines; what they follow rides along in `also`.
        expect(args?.topic ?? "").not.toMatch(/news|headline/i);
        expect(JSON.stringify(args?.also ?? [])).toMatch(/bears/i);
        // And its stories came back: on a 1-a-second Brave plan the parallel extra search
        // was once refused and silently dropped.
        const got = lastToolResultIn(turn.toolCalls, searchNews) as {
          sections?: { about: string }[];
        };
        expect(got.sections?.map((x) => x.about).join(" | ")).toMatch(/bears/i);
        expect(turn.text.length).toBeGreaterThan(40);
        await finish(session, workflows);
        await reset("memory_files");
      },
      LIVE,
    );

    test(
      "search_news: 'today' is a freshness window, never words in the topic",
      async ({ session, workflows }) => {
        const turn = await session.say("What happened with SpaceX today?");
        expectCalled(turn, searchNews);
        const [args] = toolArgsIn(turn.toolCalls, searchNews);
        expect(args?.topic).toMatch(/spacex/i);
        expect(args?.topic).not.toMatch(/today/i);
        expect(args?.freshness).toBe("day");
        expect(turn.text).toMatch(/spacex|starship|falcon|launch/i);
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
        installStubStepDelegate({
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
        installStubStepDelegate({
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
