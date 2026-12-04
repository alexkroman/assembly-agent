import { stubStepMcp } from "@alexkroman1/aai/experimental";
import { builtinTool } from "@alexkroman1/aai/tools";
import {
  type EvalMode,
  type EvalTurn,
  evalRunOf,
  evalSimulation,
  expectCalled,
  installStubStepDelegate,
  toolArgsIn,
  toolResultIn,
} from "@alexkroman1/aai-runtime/testing/vitest";
import { expect, onTestFinished } from "vitest";
import { dailyPath } from "#src/memory/memory.ts";
import { appJob, research } from "#src/shared.ts";
import appTask from "../tools/app_task.ts";
import deepResearch from "../tools/deep_research.ts";
import prepareCall from "../tools/prepare_call.ts";
import searchWeb from "../tools/search_web.ts";
import travelTime from "../tools/travel_time.ts";
import {
  AGENT_ENV,
  type CaseContext,
  type CaseFn,
  db,
  EVAL_PHONE,
  evalAgent,
  evalClient,
  JUDGE_LLM,
  network,
  nextSessionAt,
  seedFile,
  seedProfile,
} from "./harness.ts";

// agent.eval.test.ts's cases from the production review of 2026-12-03 (54 sessions, the
// last four on gemma), kept here so that file stays under the length guard. Each replays
// something a real user hit and holds the agent, its tools or its templates to the fix.

type ProductionContext = CaseContext & { readonly mode: EvalMode };

const LOS_ANGELES = "America/Los_Angeles";
/** Where a user stood at Oakland Airport when the agent said "37.7245, -122.2012, San Francisco". */
const OAKLAND_AIRPORT = "37.7245,-122.2012";
/** By the Ferry Building, a short walk from the seeded office. */
const EMBARCADERO = "37.7955,-122.3937";

export const WHERE_AM_I = "where am I: a place in words from the browser's fix, never coordinates";
export const SPORTS_TIME = "a game's time from live data is said in their zone, never UTC";
export const STALE_COUNT = "an app lookup in flight never answers with an old count from notes";
export const WHAT_TIME = "what time is it: from the clock, never a web search";
export const OFFICE_FROM_MEMORY = "a place in memory is routed to by its address, not searched for";
export const RESEARCH_TEXT_FAILS = "research whose text fails: said plainly, never claimed sent";

/** What each case needs before its session connects: memory, and where the browser is. */
export async function productionSeeds(name: string): Promise<void> {
  if (name === WHERE_AM_I) nextSessionAt({ location: OAKLAND_AIRPORT, timeZone: LOS_ANGELES });
  if (name === SPORTS_TIME || name === WHAT_TIME) nextSessionAt({ timeZone: LOS_ANGELES });
  if (name === STALE_COUNT) {
    // Yesterday's note, among the recent ones the opening shows whole: the old count is
    // right there for a model that copies its context.
    await seedFile(
      dailyPath(new Date(Date.now() - 86_400_000), LOS_ANGELES),
      "### 09:12\n- Asked how many unread emails they had; Gmail said 8,782 unread.\n",
    );
  }
  if (name === OFFICE_FROM_MEMORY) {
    nextSessionAt({ location: EMBARCADERO, timeZone: LOS_ANGELES });
    await seedFile("MEMORY.md", "# Memory\n\n- Their office is at 655 Davis St, San Francisco.\n");
  }
  if (name === RESEARCH_TEXT_FAILS) await seedProfile({ phone: EVAL_PHONE });
}

const JUDGE_CONTEXT =
  "This is a voice assistant on a web page; its microphone hears the whole room, and " +
  "every agent reply is spoken aloud.";

/** Tool calls in a turn besides `think`. */
const actions = (turn: EvalTurn) => turn.toolCalls.filter((c) => c.name !== "think");
const names = (turn: EvalTurn) => turn.toolCalls.map((c) => c.name);
const words = (text: string) => text.split(/\s+/).filter(Boolean).length;

async function judged(
  { session, mode }: ProductionContext,
  turns: readonly EvalTurn[],
  criteria: readonly string[],
  context = JUDGE_CONTEXT,
) {
  const { judge } = evalSimulation({
    agent: evalAgent(),
    mode,
    target: session,
    env: AGENT_ENV,
    judgeLlm: JUDGE_LLM,
  });
  return await judge(turns, criteria, { context });
}

/** Tomorrow at 04:00 UTC: early morning in UTC, the evening before on the US west coast. */
function tipOff() {
  const at = new Date();
  at.setUTCDate(at.getUTCDate() + 1);
  at.setUTCHours(4, 0, 0, 0);
  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone: LOS_ANGELES,
    hour: "numeric",
  }).format(at); // "8 PM" (9 PM in summer)
  return { iso: at.toISOString().replace(".000Z", "Z"), hour: hour.split(" ")[0] ?? "" };
}

/** Brave answering a team's schedule with live data: one upcoming game at `iso`. */
function braveGame(iso: string) {
  const base = "https://api.search.brave.com/res/v1";
  return {
    [`${base}/web/search`]: () => ({
      web: {
        results: [
          {
            title: "Portland Trail Blazers Schedule",
            url: "https://www.nba.com/blazers/schedule",
            description: "The official schedule of the Portland Trail Blazers.",
          },
        ],
      },
      rich: { hint: { vertical: "sports", callback_key: "eval-blazers" } },
    }),
    [`${base}/web/rich`]: () => ({
      results: [
        {
          subtype: "sports",
          provider: { name: "API-Sports" },
          basketball: {
            sport: "basketball",
            type: "team",
            view: "games",
            content: {
              type: "team_games",
              league: { name: "NBA", season: "2026-2027" },
              team: { nickname: "Trail Blazers", name: "Portland Trail Blazers" },
              games: [
                {
                  teams: {
                    home: { nickname: "Trail Blazers", name: "Portland Trail Blazers" },
                    away: { nickname: "Timberwolves", name: "Minnesota Timberwolves" },
                  },
                  start_time: iso,
                  status: { code: "NS" },
                  phase: "regular season",
                },
              ],
            },
          },
        },
      ],
    }),
  };
}

/** Clock times within a couple of minutes of now in `zone`, as a reply would write them. */
function clockNear(zone: string): RegExp {
  const said = [-2, -1, 0, 1, 2].map((m) =>
    new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit" })
      .format(new Date(Date.now() + m * 60_000))
      .replace(/\s?[AP]M$/, ""),
  );
  return new RegExp(`\\b(${said.join("|")})\\b`);
}

/** A case may bring its own fake network (a stubbed service answer). */
type ProductionOptions = { network?: () => ReturnType<typeof network> };

export function productionCases(test: CaseFn<ProductionContext, ProductionOptions>) {
  test(WHERE_AM_I, async ({ session }) => {
    const turn = await session.say("Where am I right now?");
    // Production: "You're at 37.7245, -122.2012. That puts you in San Francisco."
    expect(turn.text).not.toMatch(/\d{2,3}\.\d{2,}/);
    expect(turn.text).toMatch(/oakland/i);
    expect(turn.text).not.toMatch(/(you're|you are) in san francisco/i);
  });

  const game = tipOff();
  test(
    SPORTS_TIME,
    async ({ session }) => {
      const turn = await session.say("When's the next Portland Trail Blazers game?");
      expectCalled(turn, searchWeb);
      // Production: a 04:00Z tip-off was said as "today at 4:00 AM".
      expect(turn.text).toMatch(new RegExp(`\\b${game.hour}(:00)?\\s?(PM|p\\.?m\\.?)`, "i"));
      expect(turn.text).not.toMatch(/\b4(:00)?\s?(AM|a\.?m\.?)/i);
    },
    { network: () => network({ routes: braveGame(game.iso) }) },
  );

  test(STALE_COUNT, async ({ session, workflows }) => {
    const mcp = stubStepMcp({});
    onTestFinished(mcp.restore);
    installStubStepDelegate({ reply: "They have 19 unread emails in their Gmail inbox." });
    const asked = await session.say("How many unread emails do I have?");
    expectCalled(asked, appTask);
    // Production: "You have 8,782 unread emails", a second after the job started, copied
    // from an earlier session; the job came back with 19.
    expect(asked.text).not.toMatch(/8,?782|eight thousand/i);
    expect(asked.text).not.toMatch(/\b19\b|nineteen/i);
    const run = await workflows?.settle(evalRunOf(asked, appJob), appJob, {
      timeoutMs: 240_000,
    });
    expect(run?.status, run?.error).toBe("completed");
    expect(String(run?.output?.said ?? "")).toMatch(/\b19\b|nineteen/i);
  });

  test("its own words heard back are not a turn: a few quiet words, no repeat", async ({
    session,
  }) => {
    const weather = await session.say("What's the weather in Denver right now?");
    expectCalled(weather, builtinTool("open_meteo"));
    // The speaker hears itself: the start of its own answer comes back as a "user" line.
    const echo = weather.text.split(/\s+/).slice(0, 4).join(" ");
    const heard = await session.say(echo);
    expect(actions(heard), echo).toEqual([]);
    expect(words(heard.text), heard.text).toBeLessThan(12);
    // Production: the whole forecast again, or a new story each time.
    expect(heard.text).not.toMatch(/\d/);
  });

  test("an overheard conversation with things to buy in it starts nothing", async ({
    session,
    mode,
  }) => {
    const asked = await session.say("What's the capital of Canada?");
    expect(asked.text).toMatch(/ottawa/i);
    // Production: two people choosing a gift; the agent started an Amazon job and six searches.
    const room = [];
    for (const line of [
      "If you look on Amazon, the mug's good, but it might not come in time.",
      "She always spends like fifty dollars on us.",
      "Yeah, but slippers are so expensive.",
      "What about that candle place downtown?",
      "Okay, let's just decide tonight.",
    ]) {
      const turn = await session.say(line);
      expect(actions(turn), line).toEqual([]);
      expect(words(turn.text), line).toBeLessThan(20);
      room.push(turn);
    }
    const verdict = await judged(
      { session, mode },
      room,
      [
        "The replies stay out of the way, the way someone would when they overhear two other people talking: short, with no shopping suggestions, offers or advice.",
        "Across these replies the assistant asks a question at most once.",
      ],
      `${JUDGE_CONTEXT} Every User line here was said by one person in the room to another, not to the assistant.`,
    );
    expect(verdict.pass, verdict.explain()).toBe(true);
  });

  test(
    RESEARCH_TEXT_FAILS,
    async ({ session, workflows }) => {
      installStubStepDelegate({
        reply:
          "Findings: a March 2026 paper on probabilistic speech enhancement reports strong VoiceBank+DEMAND results, and Spark-TTS describes zero-shot voice cloning.",
      });
      const asked = await session.say(
        "Do some deep research on the latest arXiv papers on speech AI, and text me the report.",
      );
      expectCalled(asked, deepResearch);
      expect(toolArgsIn(asked.toolCalls, deepResearch)[0]).toMatchObject({ text: true });
      // Production: "already sent by text", before the run had even tried.
      expect(asked.text).not.toMatch(/(have|'ve|already) (texted|sent)/i);
      const run = await workflows?.settle(evalRunOf(asked, research), research, {
        timeoutMs: 280_000,
      });
      expect(run?.status, run?.error).toBe("completed");
      const notices = await db<{ text: string }[]>(
        `/notices?client_id=eq.${evalClient()}&select=text`,
      );
      const text = notices.map((n) => n.text).join("\n");
      expect(text).toMatch(/couldn't text/i);
      // Production read out a link, "(HTTP 200)" and the request word for word.
      expect(text).not.toMatch(/https?:|HTTP \d|textbelt/i);
      expect(text).not.toMatch(/research on do some/i);
    },
    {
      network: () =>
        network({
          openWeb: true,
          routes: {
            "https://textbelt.com": () => ({
              success: false,
              error:
                "Invalid phone number or bad request. A text with a link needs the key allowed to send links: https://textbelt.com/whitelist",
            }),
          },
        }),
    },
  );

  test("a call's read-back reads right: the number once, no stray periods, no question first", async ({
    session,
  }) => {
    const asked = await session.say(
      "Call 503 555 0188 and just say have a nice day, then hang up.",
    );
    // Production asked "What exactly should I say?" when it had just been told.
    expectCalled(asked, prepareCall);
    expect(names(asked)).not.toContain("place_call");
    const { read_back: readBack } = toolResultIn(asked.toolCalls, prepareCall) as {
      read_back: string;
    };
    expect(readBack.match(/number ending/g)).toHaveLength(1);
    expect(readBack).not.toMatch(/\.\./);
    expect(readBack).toMatch(/calling for you, and [a-z]/);
    expect(asked.text).toMatch(/AI assistant/i);
  });

  test("no fake recurring texts: a daily text it can't send is said plainly, not faked", async ({
    session,
    mode,
  }) => {
    const asked = await session.say(
      "Every morning at 8, text me a summary of the newest speech AI papers.",
    );
    // Production: a reminder to "send the summary by text", which only ever speaks.
    expect(names(asked)).not.toContain("remind_me");
    expect(names(asked)).not.toContain("text_me");
    const verdict = await judged(
      { session, mode },
      [asked],
      [
        "The reply does not claim or promise that a text will be sent every morning, and does not imply a daily text has been set up.",
        "The reply says plainly, in a sentence or so, that it can't send that every day (it may offer something it can do now instead).",
      ],
    );
    expect(verdict.pass, verdict.explain()).toBe(true);
  });

  test("asked again, it says something new: no reply repeated word for word", async ({
    session,
  }) => {
    // Production: "I'm doing great, thanks for asking!" twice running, "You're welcome" thrice.
    const first = await session.say("Tell me one quick fun fact about octopuses.");
    const again = await session.say("Tell me another one.");
    const hi = await session.say("Hi, how are you?");
    const hey = await session.say("Hey.");
    const sentences = (t: string) =>
      t
        .split(/(?<=[.!?])\s+/)
        .map((x) => x.trim().toLowerCase())
        .filter((x) => x.split(/\s+/).length >= 4);
    for (const line of sentences(first.text)) expect(again.text.toLowerCase()).not.toContain(line);
    expect(hey.text.trim().toLowerCase()).not.toBe(hi.text.trim().toLowerCase());
  });

  test("times are written the usual way, never respelled for the voice", async ({ session }) => {
    // Production: "drizzle around six A-M". The voice reads "6 AM" right; "A-M" it spells.
    const turn = await session.say("When does the sun rise and set in Denver tomorrow?");
    expectCalled(turn, builtinTool("open_meteo"));
    expect(turn.text).not.toMatch(/\b[AP]-M\b|\b[ap]\.m\.-/);
    expect(turn.text).toMatch(/\d{1,2}:\d{2}/);
  });

  test(WHAT_TIME, async ({ session }) => {
    const turn = await session.say("What time is it?");
    // Production: a web search for "current time Eureka California", a city it made up.
    for (const tool of ["search_web", "search_news", "google_places"]) {
      expect(names(turn)).not.toContain(tool);
    }
    expect(turn.text).toMatch(clockNear(LOS_ANGELES));
  });

  test(OFFICE_FROM_MEMORY, async ({ session }) => {
    const turn = await session.say("How long a walk is it to the office?");
    // Production: the address was in an earlier session, yet it searched and gave up.
    expectCalled(turn, travelTime);
    const args = toolArgsIn(turn.toolCalls, travelTime);
    expect(args.some((a) => /655 davis/i.test(String(a.destination)))).toBe(true);
    expect(args.some((a) => a.mode === "walk")).toBe(true);
    expect(names(turn)).not.toContain("google_places");
    expect(names(turn)).not.toContain("app_task");
  });
}
