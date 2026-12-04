import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { expect, test } from "vitest";
import searchWeb from "../../tools/search_web.ts";
import { compact, fitted, isoOf, ruleFor, statusOf } from "./brave-rich.ts";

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
