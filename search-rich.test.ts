import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { expect, test } from "vitest";
import { compact, fitted, ruleFor } from "./brave.ts";
import searchWeb from "./tools/search_web.ts";

// Rich results in search_web: when Brave's search says it has live data for the query
// (a `rich.hint`), the data is fetched by its callback key, cleaned of what a speaker
// can't use, and put first with the rule for saying it. Any failure there leaves the web
// results standing.

const env = { BRAVE_API_KEY: "brave-test" };
const ctx = () => createToolContext({ env });

type Reply = { status?: number; body?: unknown };

function brave(search: Reply, rich: Reply = { body: {} }) {
  return installStubFetchRoutes({
    "GET api.search.brave.com": (req) => (req.pathname.endsWith("/web/rich") ? rich : search),
  });
}

const page = { title: "Blazers schedule", url: "https://nba.com/blazers" };
const hinted = (vertical = "basketball") => ({
  web: { results: [page] },
  rich: { type: "rich", hint: { vertical, callback_key: "k123" } },
});

test("a hint fetches the live data by its key and puts it first, cleaned, with its rule", async () => {
  const net = brave(
    { body: hinted() },
    {
      body: {
        type: "rich",
        results: [
          {
            type: "rich",
            subtype: "basketball",
            basketball: {
              status: "final",
              home: { name: "Trail Blazers", score: 112, logo: "https://x/logo.png", id: "t1" },
              away: { name: "Lakers", score: 104, team_url: "https://x" },
              note: "",
              venue: null,
            },
          },
        ],
      },
    },
  );
  const out = await runTool(searchWeb, { query: "blazers score" }, ctx());
  expect(out).toMatchObject({
    live: [
      {
        kind: "basketball",
        data: {
          status: "final",
          home: { name: "Trail Blazers", score: 112 },
          away: { name: "Lakers", score: 104 },
        },
      },
    ],
    how: expect.stringContaining("Sports data"),
    results: [{ title: "Blazers schedule" }],
  });
  const data = JSON.stringify((out as { live: unknown }).live);
  expect(data).not.toMatch(/logo|"t1"|team_url|venue|"note"/);
  const [search, rich] = net.to("GET api.search.brave.com");
  expect(search?.searchParams.get("enable_rich_callback")).toBe("true");
  expect(search?.searchParams.get("result_filter")).toBe("web,news,rich");
  expect(rich?.pathname).toBe("/res/v1/web/rich");
  expect(rich?.searchParams.get("callback_key")).toBe("k123");
});

test("without a hint there is no second call", async () => {
  const net = brave({ body: { web: { results: [page] } } });
  const out = await runTool(searchWeb, { query: "blazers" }, ctx());
  expect(out).not.toHaveProperty("live");
  expect(net.to("GET api.search.brave.com")).toHaveLength(1);
});

test("live data alone is an answer; a payload without a subtype is read under the hint's", async () => {
  brave(
    { body: { rich: { hint: { vertical: "stock", callback_key: "k" } } } },
    { body: { results: [{ price: 182.4, change_percent: 1.2, currency: "USD" }] } },
  );
  const out = await runTool(searchWeb, { query: "apple stock" }, ctx());
  expect(out).toMatchObject({
    live: [{ kind: "stock", data: { price: 182.4, change_percent: 1.2, currency: "USD" } }],
    how: expect.stringContaining("Market data"),
    results: [],
  });
});

test("the rich call failing, or answering nothing usable, leaves the web results", async () => {
  for (const rich of [
    { status: 500, body: {} },
    { body: { nope: true } },
    { body: { results: [{ type: "rich", subtype: "weather", weather: { icon: "sun.png" } }] } },
  ]) {
    brave({ body: hinted("weather") }, rich);
    const out = await runTool(searchWeb, { query: "weather portland" }, ctx());
    expect(out).not.toHaveProperty("live");
    expect(out).toMatchObject({ results: [{ title: "Blazers schedule" }] });
  }
});

test("every vertical Brave lists has a rule, and an unknown one a safe default", () => {
  const rules = {
    american_football: "Sports",
    baseball: "Sports",
    cricket: "Sports",
    football: "Sports",
    ice_hockey: "Sports",
    stock: "Market",
    currency: "Market",
    cryptocurrency: "Market",
    web3: "Market",
    weather: "Weather",
    package_tracker: "Tracking",
    definitions: "Language",
    translator: "Language",
    calculator: "computed",
    unit_conversion: "computed",
    unix_timestamp: "computed",
  };
  for (const [vertical, word] of Object.entries(rules)) expect(ruleFor(vertical)).toContain(word);
  expect(ruleFor("something_new")).toContain("answer only from its fields");
});

test("compact drops pictures, links and empties at any depth; fitted caps a long list", () => {
  expect(
    compact({ a: [{ b: "x", image: "y" }, { c: null }], d: { e: { f: { thumbnail: "z" } } } }),
  ).toEqual({ a: [{ b: "x" }] });
  const deep = { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } };
  expect(compact(deep)).toBeUndefined();
  const season = {
    games: Array.from({ length: 80 }, (_, i) => ({
      a: `${i}`.repeat(290),
      b: "x".repeat(290),
      c: "y".repeat(290),
    })),
  };
  const out = fitted(season) as { games: unknown[] };
  expect(out.games).toHaveLength(6);
  expect(JSON.stringify(out).length).toBeLessThanOrEqual(6000);
  expect(
    fitted({ text: "y".repeat(300), list: Array.from({ length: 1 }, () => "z".repeat(9000)) }),
  ).toBeDefined();
  const huge = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, "w".repeat(290)]));
  expect(fitted(huge)).toBeUndefined();
});

test("a network failure on the rich call is thrown, not mistaken for no data", async () => {
  installStubFetchRoutes({
    "GET api.search.brave.com": (req) => {
      if (req.pathname.endsWith("/web/rich")) throw new TypeError("network down");
      return { body: hinted() };
    },
  });
  await expect(runTool(searchWeb, { query: "blazers score" }, ctx())).rejects.toThrow(/network/);
});
