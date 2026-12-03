import { setSessionLocation } from "@alexkroman1/aai/host-internal";
import { builtinTool } from "@alexkroman1/aai/tools";
import {
  expectCalled,
  lastToolResultIn,
  toolArgsIn,
  toolResultIn,
} from "@alexkroman1/aai-runtime/testing/vitest";
import { expect } from "vitest";
import { type CaseContext, type CaseFn, finish, reset, seedProfile } from "./_eval-harness.ts";
import airQuality from "./tools/air_quality.ts";
import placeDetails from "./tools/place_details.ts";
import pollen from "./tools/pollen.ts";
import searchNews from "./tools/search_news.ts";
import searchWeb from "./tools/search_web.ts";
import travelTime from "./tools/travel_time.ts";

// agent.eval.test.ts's Places, Routes and Brave cases, kept here so that file stays
// under the length guard (`aai eval` runs only that one file, so they can't be a
// suite of their own). Every case is LIVE: a real model on the real services.

const LIVE = { live: true } as const;

/** Seeded with what they follow before its session connects (agent.eval.test.ts). */
export const SEEDED_FOLLOWS =
  "search_news: 'what's the news?' is the headlines plus what they follow";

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

/**
 * Where they are (the browser's location), Places (Places API), travel times (Routes
 * API), and the web and news (Brave).
 */
export function placesAndWebCases(test: CaseFn<CaseContext, typeof LIVE>) {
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
      // A price said aloud may be in digits or in words ("one hundred forty-six dollars").
      expect(turn.text).toMatch(/\d|dollars?|hundred|thousand/i);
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
}
