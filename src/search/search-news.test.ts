import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { afterEach, beforeEach, expect, test } from "vitest";
import searchNews, { topicOf } from "../../tools/search_news.ts";
import { braveRetry } from "./brave.ts";

// search_news: Brave's News API. Time words are a filter, never query words;
// "what's the news?" is the day's top headlines plus what they follow (`also`); every
// story names its outlet and age; an extra search failing never sinks the main one.

const env = { BRAVE_API_KEY: "brave-test" };
const ctx = () => createToolContext({ env });

// Brave's per-second cap is waited out (brave.ts); no real waiting here.
beforeEach(() => {
  braveRetry.delayMs = 0;
});
afterEach(() => {
  braveRetry.delayMs = 1100;
});

type Reply = { status?: number; body?: unknown };

/** Brave's news endpoint, answering per query. */
function news(byQuery: Record<string, Reply>) {
  return installStubFetchRoutes({
    "GET api.search.brave.com": (req) => byQuery[req.searchParams.get("q") ?? ""] ?? { body: {} },
  });
}

const asked = (net: ReturnType<typeof news>) =>
  net.to("GET api.search.brave.com").map((h) => ({
    path: h.pathname,
    q: h.searchParams.get("q"),
    freshness: h.searchParams.get("freshness"),
    country: h.searchParams.get("country"),
  }));

const result = (title: string, url: string, extra: Record<string, unknown> = {}) => ({
  title,
  url,
  description: `${title} &amp; more`,
  ...extra,
});

test("time words are moved out of the query and into freshness", () => {
  expect(topicOf("latest news on the Trail Blazers")).toEqual({
    topic: "on the Trail Blazers",
    recent: false,
  });
  expect(topicOf("today's headlines")).toEqual({ topic: "", recent: true });
  expect(topicOf("breaking: Japan earthquake")).toEqual({
    topic: "Japan earthquake",
    recent: true,
  });
  expect(topicOf(undefined)).toEqual({ topic: "", recent: false });
});

test("a topic: stories with outlet, age and breaking, from the news endpoint", async () => {
  const net = news({
    "mortgage rates": {
      body: {
        results: [
          result("Rates dip", "https://www.reuters.com/a", {
            age: "2 hours ago",
            breaking: true,
            meta_url: { hostname: "www.reuters.com" },
            extra_snippets: ["The Fed held."],
          }),
        ],
      },
    },
  });
  const out = await runTool(searchNews, { topic: "latest mortgage rates" }, ctx());
  expect(out).toEqual({
    sections: [
      {
        about: "mortgage rates",
        stories: [
          {
            headline: "Rates dip",
            source: "reuters.com",
            url: "https://www.reuters.com/a",
            age: "2 hours ago",
            breaking: true,
            summary: "Rates dip & more",
            more: ["The Fed held."],
          },
        ],
      },
    ],
    note: expect.stringContaining("naming the outlet"),
  });
  // No freshness: they named no window, and the topic wasn't "today's".
  expect(asked(net)).toEqual([
    { path: "/res/v1/news/search", q: "mortgage rates", freshness: null, country: null },
  ]);
});

test("'what's the news?' is today's top headlines plus what they follow, deduped", async () => {
  const net = news({
    "top headlines": { body: { results: [result("Big story", "https://a.com/1")] } },
    "Portland Timbers": {
      body: {
        query: { altered: "Portland Timbers" },
        results: [result("Big story", "https://a.com/1"), result("Timbers win", "https://b.com/2")],
      },
    },
    "heat pumps": { status: 500, body: {} },
  });
  const out = await runTool(
    searchNews,
    { also: ["Portland Timbers", "latest heat pumps", "Portland Timbers"] },
    ctx(),
  );
  expect(out).toMatchObject({
    window: "past day",
    sections: [
      { about: "top headlines", stories: [{ headline: "Big story" }] },
      { about: "Portland Timbers", stories: [{ headline: "Timbers win" }] },
    ],
  });
  expect(asked(net).map((a) => [a.q, a.freshness])).toEqual([
    ["top headlines", "pd"],
    ["Portland Timbers", "pd"],
    ["heat pumps", "pd"],
  ]);
});

test("their window and another country are passed through", async () => {
  const net = news({ election: { body: { results: [result("Vote", "https://c.de/x")] } } });
  await runTool(searchNews, { topic: "election", freshness: "week", country: "de" }, ctx());
  expect(asked(net)).toEqual([
    { path: "/res/v1/news/search", q: "election", freshness: "pw", country: "DE" },
  ]);
});

test("nothing found says so with its window, and never to fill it from memory", async () => {
  news({ "today's zxqv": { body: { results: [] } } });
  const out = await runTool(searchNews, { topic: "today's zxqv" }, ctx());
  expect(out).toMatchObject({ error: expect.stringContaining('"zxqv" from the past day') });
  expect(out).toMatchObject({ error: expect.stringContaining("not news") });
});

test("a web address is refused, and the main search failing is the answer", async () => {
  const net = news({ rates: { status: 429, body: {} } });
  expect(await runTool(searchNews, { topic: "https://cnn.com" }, ctx())).toMatchObject({
    error: expect.stringContaining("visit_webpage"),
  });
  expect(net.to("GET api.search.brave.com")).toEqual([]);
  expect(await runTool(searchNews, { topic: "rates" }, ctx())).toMatchObject({
    error: expect.stringContaining("busy"),
  });
});

test("a body it doesn't know is skipped like an empty one", async () => {
  news({ rates: { body: { results: "nope" } } });
  expect(await runTool(searchNews, { topic: "rates" }, ctx())).toMatchObject({
    error: expect.stringContaining("No news found"),
  });
});

test("extra searches refused by the per-second cap are retried, not dropped", async () => {
  // The free plan's 1 a second: the parallel `also` searches came back 429 and the
  // things they follow silently vanished from "what's the news?".
  const refused = new Set<string>();
  const net = installStubFetchRoutes({
    "GET api.search.brave.com": (req) => {
      const q = req.searchParams.get("q") ?? "";
      if (q !== "top headlines" && !refused.has(q)) {
        refused.add(q);
        return { status: 429, body: {} };
      }
      return {
        body: { results: [result(`${q} story`, `https://news.example/${encodeURIComponent(q)}`)] },
      };
    },
  });
  const out = await runTool(searchNews, { also: ["Chicago Bears"] }, ctx());
  expect(out).toMatchObject({
    sections: [{ about: "top headlines" }, { about: "Chicago Bears" }],
  });
  expect(net.to("GET api.search.brave.com")).toHaveLength(3);
});
