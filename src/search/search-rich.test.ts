import { setSessionTimeZone } from "@alexkroman1/aai/host-internal";
import { createToolContext, type FetchRouteRequest, runTool } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { expect, test } from "vitest";
import { installFakeSupabase, SUPABASE_ENV } from "#test/helpers/supabase.ts";
import searchWeb from "../../tools/search_web.ts";
import { compact, fitted, isoOf, richOf, ruleFor, statusOf } from "./brave-rich.ts";

// Rich results in search_web, in the shapes of Brave's reference (Web Search › Rich
// search): fetched by the hint's callback key, read from the field each vertical lives in,
// made readable (dates, game states, no pictures or charts), credited, and paired with the
// rule for saying them. Any failure there leaves the web results standing.

const env = { BRAVE_API_KEY: "brave-test" };
const ctx = () => createToolContext({ env });

type Reply = { status?: number; body?: unknown };

function brave(search: Reply, rich: Reply = { body: {} }) {
  return installStubFetchRoutes({
    "GET api.search.brave.com": (req) => (req.pathname.endsWith("/web/rich") ? rich : search),
  });
}

const page = { title: "Blazers schedule", url: "https://nba.com/blazers" };
const hinted = (vertical: string) => ({
  web: { results: [page] },
  rich: { type: "rich", hint: { vertical, callback_key: "k123" } },
});
const NOV_30_7PM_UTC = 1_796_065_200; // 2026-11-30T19:00:00Z

/** A search for `query` whose rich call answers `results`. */
async function richSearch(vertical: string, results: unknown[], extra: object = {}) {
  const net = brave({ body: hinted(vertical) }, { body: { type: "rich", results, ...extra } });
  const out = await runTool(searchWeb, { query: "anything" }, ctx());
  return { net, out: out as Record<string, unknown> & { live?: { data: unknown }[] } };
}

test("a game: read from its sport's field, status in words, time as a date, credited", async () => {
  const { net, out } = await richSearch("sports", [
    {
      type: "rich",
      subtype: "sports",
      provider: { name: "API-Sports", url: "https://api-sports.io", img: "x.png" },
      basketball: {
        sport: "basketball",
        type: "fixture",
        view: "fixture",
        content: {
          league: { id: 12, name: "NBA", logo: "nba.png", season: "2026-2027" },
          id: 991,
          start_time: NOV_30_7PM_UTC,
          teams: {
            home: { id: 1, name: "Portland Trail Blazers", logo: "p.png" },
            away: { id: 2, name: "Los Angeles Lakers", logo: "l.png" },
          },
          status: { code: "Q3" },
          score: { home: 78, away: 71 },
          video: { url: "https://v" },
        },
      },
    },
  ]);
  expect(out).toMatchObject({
    live: [
      {
        kind: "basketball",
        source: "API-Sports",
        data: {
          type: "fixture",
          content: {
            league: { name: "NBA", season: "2026-2027" },
            start_time: "2026-11-30T19:00:00Z",
            teams: {
              home: { name: "Portland Trail Blazers" },
              away: { name: "Los Angeles Lakers" },
            },
            status: { code: "Q3", state: "in progress", stage: "the third quarter" },
            score: { home: 78, away: 71 },
          },
        },
      },
    ],
    how: expect.stringContaining("Call a game live only when"),
    results: [{ title: "Blazers schedule" }],
  });
  expect(JSON.stringify(out.live)).not.toMatch(/png|"id"|video|api-sports\.io/);
  const [search, rich] = net.to("GET api.search.brave.com");
  expect(search?.searchParams.get("enable_rich_callback")).toBe("true");
  expect(search?.searchParams.get("result_filter")).toBe("web,news,rich");
  expect(rich?.pathname).toBe("/res/v1/web/rich");
  expect(rich?.searchParams.get("callback_key")).toBe("k123");
});

test("a stock is read from `stock`, without its chart, as of its update", async () => {
  const { out } = await richSearch("stocks", [
    {
      subtype: "stocks",
      stock: {
        asset_info: { symbol: "AAPL", name: "Apple Inc", currency: "USD", exchange: "NASDAQ" },
        quote: {
          latest_price: 182.4,
          change_percent: 1.2,
          currency: "USD",
          latest_update: NOV_30_7PM_UTC * 1000,
        },
        timeseries: { time_range: "1d", timeseries: [{ close: 1 }] },
      },
    },
  ]);
  expect(out.live).toEqual([
    {
      kind: "stocks",
      data: {
        asset_info: { symbol: "AAPL", name: "Apple Inc", currency: "USD", exchange: "NASDAQ" },
        quote: {
          latest_price: 182.4,
          change_percent: 1.2,
          currency: "USD",
          latest_update: "2026-11-30T19:00:00Z",
        },
      },
    },
  ]);
  expect(out.how).toMatch(/never call it live/);
});

test("each vertical brings the rule that says what it lacks", async () => {
  const tracker = await richSearch("packagetracker", [
    {
      subtype: "packagetracker",
      packagetracker: {
        matched: [
          {
            tracking_number: "1Z999",
            tracking_url: "https://ups.com/t",
            courier: { name: "UPS", service: "Ground", code: "ups", domain: "ups.com" },
          },
        ],
      },
    },
  ]);
  expect(tracker.out).toMatchObject({
    live: [
      {
        kind: "packagetracker",
        data: { matched: [{ tracking_number: "1Z999", courier: { name: "UPS" } }] },
      },
    ],
    how: expect.stringContaining("NO delivery status"),
  });
  const units = await richSearch("unitconversion", [
    {
      subtype: "unitconversion",
      unitconversion: { amount: 5, from_unit: "mile", to_unit: "kilometer" },
    },
  ]);
  expect(units.out.how).toMatch(/work it out with calculate/);
});

test("a result without a subtype is read under the hint's vertical, or found by its sport", async () => {
  const currency = await richSearch("currency", [
    {
      currency: { conversion: { result: 92.1, info: { rate: 0.921, timestamp: NOV_30_7PM_UTC } } },
    },
  ]);
  expect(currency.out.live).toEqual([
    {
      kind: "currency",
      data: {
        conversion: { result: 92.1, info: { rate: 0.921, timestamp: "2026-11-30T19:00:00Z" } },
      },
    },
  ]);
  const hockey = await richSearch("", [{ ice_hockey: { type: "team", view: "games" } }]);
  expect(hockey.out.live).toEqual([{ kind: "ice_hockey", data: { type: "team", view: "games" } }]);
  const unknown = await richSearch("", [{ type: "rich", language: "en" }]);
  expect(unknown.out).not.toHaveProperty("live");
});

test("a failed callback, an HTTP failure or nothing usable leaves the web results", async () => {
  for (const rich of [
    {
      body: {
        results: [{ subtype: "calculator", calculator: { answer: 4 } }],
        response_callback_info: { callback_key: "k", callback_status: "failure" },
      },
    },
    { status: 500, body: {} },
    { body: { results: "nope" } },
    {
      body: {
        results: [
          { subtype: "weather", weather: { current_weather: { weather: { icon: "01d" } } } },
        ],
      },
    },
  ]) {
    brave({ body: hinted("weather") }, rich);
    const out = await runTool(searchWeb, { query: "weather portland" }, ctx());
    expect(out).not.toHaveProperty("live");
    expect(out).toMatchObject({ results: [{ title: "Blazers schedule" }] });
  }
});

test("without a hint there is no second call; live data alone is an answer", async () => {
  const net = brave({ body: { web: { results: [page] } } });
  expect(await runTool(searchWeb, { query: "blazers" }, ctx())).not.toHaveProperty("live");
  expect(net.to("GET api.search.brave.com")).toHaveLength(1);
  brave(
    { body: { rich: { hint: { vertical: "calculator", callback_key: "k" } } } },
    {
      body: { results: [{ subtype: "calculator", calculator: { expression: "2+2", answer: 4 } }] },
    },
  );
  expect(await runTool(searchWeb, { query: "2+2" }, ctx())).toMatchObject({
    live: [{ kind: "calculator", data: { expression: "2+2", answer: 4 } }],
    results: [],
  });
});

test("a network failure on the rich call is thrown, not mistaken for no data", async () => {
  installStubFetchRoutes({
    "GET api.search.brave.com": (req) => {
      if (req.pathname.endsWith("/web/rich")) throw new TypeError("network down");
      return { body: hinted("sports") };
    },
  });
  await expect(runTool(searchWeb, { query: "blazers score" }, ctx())).rejects.toThrow(/network/);
});

test("every status code Brave documents has words, and an unknown one is left as it came", () => {
  expect(statusOf("FT")).toEqual({ code: "FT", state: "final" });
  expect(statusOf("PST")).toEqual({ code: "PST", state: "postponed" });
  expect(statusOf("NS")).toEqual({ code: "NS", state: "not started" });
  expect(statusOf("HT")).toEqual({ code: "HT", state: "in progress", stage: "halftime" });
  expect(statusOf("P2")).toMatchObject({ stage: "the second period" });
  expect(statusOf("IN9")).toMatchObject({ stage: "the ninth inning" });
  expect(statusOf("SDL")).toEqual({ code: "SDL" });
  const documented =
    "FT AET Q1 Q2 Q3 Q4 NS POST CANC INT DEL LIVE FFA FFH FFB BT ET 1H 2H HT P PEN PST SUSP " +
    "TBD ABN BRK STM INTR ABD IN1 IN5 AOT OT P1 P3 PT AW AP";
  for (const code of documented.split(" ")) expect(statusOf(code)).toHaveProperty("state");
});

test("every vertical has a rule, sports by any sport, and an unknown one a safe default", () => {
  const verticals = {
    sports: "Sports",
    american_football: "Sports",
    cricket: "Sports",
    formula1: "Formula 1",
    stocks: "Stock",
    cryptocurrency: "Crypto",
    currency: "Exchange",
    weather: "open_meteo",
    packagetracker: "tracking",
    definitions: "Dictionary",
    calculator: "Calculator",
    unitconversion: "calculate",
    unixtimestamp: "Timestamp",
  };
  for (const [vertical, word] of Object.entries(verticals))
    expect(ruleFor(vertical)).toContain(word);
  expect(ruleFor("something_new")).toContain("answer only from its fields");
});

test("compact drops pictures, charts and empties at any depth; fitted caps long lists", () => {
  expect(isoOf(0.5)).toBe("1970-01-01T00:00:00.500Z");
  expect(
    compact({ a: [{ b: "x", img: "y" }, { c: null }], hours3: [1], status: "ok", start_time: 0 }),
  ).toEqual({ a: [{ b: "x" }], status: "ok" });
  let deep: unknown = { leaf: 1 };
  for (let i = 0; i < 12; i++) deep = { next: deep };
  expect(compact(deep)).toBeUndefined();
  const standings = {
    standings: Array.from({ length: 80 }, (_, i) => ({
      a: `${i}`.repeat(290),
      b: "x".repeat(290),
      c: "y".repeat(290),
    })),
  };
  const out = fitted(standings) as { standings: unknown[] };
  expect(out.standings).toHaveLength(6);
  const huge = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "w".repeat(290)]));
  expect(fitted(huge)).toBeUndefined();
});

test("times come back in their zone, Unix or ISO, so the model converts nothing", () => {
  const game = {
    start_time: "2026-12-04T04:00:00Z",
    game_time: 1_796_356_800,
    teams: { home: { name: "Portland Trail Blazers" } },
  };
  const out = compact(game, 10, 0, "America/Los_Angeles") as Record<string, string>;
  // 04:00Z on Dec 4 is 8 PM the evening before in Los Angeles.
  expect(out.start_time).toBe("Thu, Dec 3, 8:00 PM");
  expect(out.game_time).toMatch(/^[A-Z][a-z]{2}, [A-Z][a-z]{2} \d+, \d+:\d{2} [AP]M$/);
  // Unknown zone: UTC, as before, and the rule says so.
  expect((compact(game) as Record<string, string>).start_time).toBe("2026-12-04T04:00:00Z");
  expect(ruleFor("basketball", true)).toMatch(/already in their time zone/);
  expect(ruleFor("basketball", true)).not.toMatch(/UTC/);
  expect(ruleFor("basketball")).toMatch(/Times are UTC/);
  expect(ruleFor("stocks", true)).toMatch(/latest_update, already in their time zone/);
});

test("a time field that isn't a moment is kept as text, never invented", () => {
  const out = compact(
    { start_time: "TBD", sunrise: "2026-12-04", sunset: "2026-13-45T25:99Z" },
    10,
    0,
    "UTC",
  ) as Record<string, string>;
  expect(out.start_time).toBe("TBD");
  expect(out.sunrise).toBe("2026-12-04");
  expect(out.sunset).toBe("2026-13-45T25:99Z");
  // With no zone, an ISO moment stays exactly as it came.
  expect(compact({ start_time: "2026-12-04T04:00:00Z" })).toEqual({
    start_time: "2026-12-04T04:00:00Z",
  });
  // Empty text and lists of nothing are dropped, not kept as blanks.
  expect(compact({ a: "", b: [null] })).toBeUndefined();
});

/** Brave answering with one game at 04:00Z on Dec 4, for the zone tests. */
const tipOff = (req: FetchRouteRequest) =>
  req.host !== "api.search.brave.com"
    ? undefined
    : req.pathname.endsWith("/web/rich")
      ? {
          body: {
            type: "rich",
            results: [
              {
                type: "rich",
                subtype: "sports",
                basketball: { games: [{ start_time: "2026-12-04T04:00:00Z" }] },
              },
            ],
          },
        }
      : { body: hinted("sports") };

const startOf = (out: unknown) => JSON.stringify(out).match(/"start_time":"([^"]+)"/)?.[1] ?? "";

test("a game's time: the browser's zone this session, else the profile's, else UTC", async () => {
  installStubFetchRoutes([tipOff]);
  setSessionTimeZone("s-la", "America/Los_Angeles");
  const la = await runTool(
    searchWeb,
    { query: "blazers" },
    createToolContext({ env, sessionId: "s-la" }),
  );
  expect(startOf(la)).toBe("Thu, Dec 3, 8:00 PM");
  expect((la as { how: string }).how).toMatch(/already in their time zone/);

  // No zone from the browser: the one saved on their profile.
  installFakeSupabase(
    { profile: [{ client_id: "u_chi", key: "timezone", value: "America/Chicago" }] },
    [tipOff],
  );
  const saved = createToolContext({ env: { ...env, ...SUPABASE_ENV }, clientId: "u_chi" });
  expect(startOf(await runTool(searchWeb, { query: "blazers" }, saved))).toBe(
    "Thu, Dec 3, 10:00 PM",
  );

  // A zone Intl doesn't know, and no one signed in: UTC, and the rule says to convert.
  installFakeSupabase({ profile: [{ client_id: "u_bad", key: "timezone", value: "Mars/Base" }] }, [
    tipOff,
  ]);
  setSessionTimeZone("s-bad", "Mars/Base");
  const bad = createToolContext({
    env: { ...env, ...SUPABASE_ENV },
    clientId: "u_bad",
    sessionId: "s-bad",
  });
  const utc = await runTool(searchWeb, { query: "blazers" }, bad);
  expect(startOf(utc)).toBe("2026-12-04T04:00:00Z");
  expect((utc as { how: string }).how).toMatch(/Times are UTC/);
  installStubFetchRoutes([tipOff]);
  expect(startOf(await runTool(searchWeb, { query: "blazers" }, ctx()))).toBe(
    "2026-12-04T04:00:00Z",
  );
  // A profile that can't be read costs the zone, never the search.
  installStubFetchRoutes([tipOff, () => ({ status: 500, body: { message: "down" } })]);
  const down = createToolContext({ env: { ...env, ...SUPABASE_ENV }, clientId: "u_down" });
  expect(startOf(await runTool(searchWeb, { query: "blazers" }, down))).toBe(
    "2026-12-04T04:00:00Z",
  );
});

test("no hint is no live data, and data under no vertical or sport is left out", async () => {
  expect(await richOf(ctx(), undefined)).toBeUndefined();
  brave(
    { body: { web: { results: [page] }, rich: { hint: { callback_key: "k1" } } } },
    { body: { type: "rich", results: [{ type: "rich", mystery: { a: 1 } }] } },
  );
  expect(await runTool(searchWeb, { query: "anything" }, ctx())).not.toHaveProperty("live");
});
