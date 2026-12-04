import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { afterEach, beforeEach, expect, test } from "vitest";
import searchWeb from "../../tools/search_web.ts";
import { braveRetry, plain } from "./brave.ts";

// search_web: Brave on the agent's key, results that name their site and age so the model
// can say where an answer came from and how current it is, and its refusals: a
// web address is not a query, and an empty search is said plainly, never filled in.

const env = { BRAVE_API_KEY: "brave-test" };
const ctx = () => createToolContext({ env });

// Brave's per-second cap is waited out (brave.ts); no real waiting here.
beforeEach(() => {
  braveRetry.delayMs = 0;
});
afterEach(() => {
  braveRetry.delayMs = 1100;
});

function brave(answer: { status?: number; body?: unknown }) {
  return installStubFetchRoutes({ "GET api.search.brave.com": answer });
}

test("asks Brave with the key, extra snippets and freshness, and says each result's site", async () => {
  const net = brave({
    body: {
      query: { altered: "portland library hours sunday" },
      web: {
        results: [
          {
            title: "Hours &amp; Locations | Multnomah County Library",
            url: "https://www.multco.us/library/hours",
            description: "Central Library is open <strong>Sunday</strong> 10&nbsp;a.m. to 6 p.m.",
            age: "2 weeks ago",
            extra_snippets: ["Holiday closures are listed below."],
            meta_url: { hostname: "www.multco.us" },
          },
        ],
      },
      news: { results: [{ title: "Library adds Sunday hours", url: "https://kgw.com/a" }] },
    },
  });
  const out = await runTool(
    searchWeb,
    { query: "portland libary hours sunday", freshness: "month" },
    ctx(),
  );
  expect(out).toMatchObject({
    searched_for: "portland library hours sunday",
    results: [
      {
        title: "Hours & Locations | Multnomah County Library",
        site: "multco.us",
        age: "2 weeks ago",
        snippet: "Central Library is open Sunday 10 a.m. to 6 p.m.",
        more: ["Holiday closures are listed below."],
      },
    ],
    news: [{ site: "kgw.com" }],
  });
  const [call] = net.to("GET api.search.brave.com");
  expect(call?.headers["x-subscription-token"]).toBe("brave-test");
  expect(call?.searchParams.get("freshness")).toBe("pm");
  expect(call?.searchParams.get("extra_snippets")).toBe("true");
});

test("a web address is not a search: it points at visit_webpage and asks nothing", async () => {
  const net = brave({ body: {} });
  const out = await runTool(searchWeb, { query: "https://example.com/menu" }, ctx());
  expect(out).toMatchObject({ error: expect.stringContaining("visit_webpage") });
  expect(net.to("GET api.search.brave.com")).toEqual([]);
});

test("nothing found says to retry once with other words, never to fill it from memory", async () => {
  brave({ body: { web: { results: [] } } });
  const out = await runTool(searchWeb, { query: "zxqv nothing" }, ctx());
  expect(out).toMatchObject({ error: expect.stringContaining("never fill the gap from memory") });
});

test("a refused key and a rate limit are failures the model can say", async () => {
  brave({ status: 401, body: { error: { detail: "bad token" } } });
  expect(await runTool(searchWeb, { query: "anything" }, ctx())).toMatchObject({
    error: expect.stringContaining("isn't set up"),
  });
  brave({ status: 429, body: {} });
  expect(await runTool(searchWeb, { query: "anything" }, ctx())).toMatchObject({
    error: expect.stringContaining("busy"),
  });
});

test("a 429 from Brave's per-second cap is waited out, then searched again", async () => {
  let calls = 0;
  const net = installStubFetchRoutes({
    "GET api.search.brave.com": () =>
      ++calls === 1
        ? { status: 429, body: {} }
        : { body: { web: { results: [{ title: "It worked", url: "https://a.example/" }] } } },
  });
  const out = await runTool(searchWeb, { query: "anything" }, ctx());
  expect(out).toMatchObject({ results: [{ title: "It worked" }] });
  expect(net.to("GET api.search.brave.com")).toHaveLength(2);
});

test("plain() drops tags, decodes entities and caps the length", () => {
  expect(plain("<b>Tom</b> &amp; Jerry&#39;s &#x2014; ok")).toBe("Tom & Jerry's — ok");
  expect(plain("a".repeat(10), 4)).toBe("aaaa…");
});

test("an unknown entity is left as it is, and a result without a hostname is named by its URL", async () => {
  expect(plain("fish &chips; &copy; &hellip;")).toBe("fish &chips; © …");
  brave({
    body: {
      web: {
        results: [
          { title: "A", url: "https://www.example.org/x" },
          { title: "B", url: "not a url" },
        ],
      },
    },
  });
  const out = await runTool(searchWeb, { query: "anything" }, ctx());
  expect(out).toMatchObject({
    results: [
      { site: "example.org", snippet: "" },
      { site: "not a url", snippet: "" },
    ],
  });
  expect(out).not.toHaveProperty("news");
  expect(out).not.toHaveProperty("searched_for");
});

test("any other HTTP failure, or a body it doesn't know, is said plainly", async () => {
  brave({ status: 500, body: {} });
  expect(await runTool(searchWeb, { query: "anything" }, ctx())).toMatchObject({
    error: "Web search failed (HTTP 500).",
  });
  brave({ body: { web: { results: "nope" } } });
  expect(await runTool(searchWeb, { query: "anything" }, ctx())).toMatchObject({
    error: expect.stringContaining("shape"),
  });
});

test("a missing key is the deploy's problem, not a search result", async () => {
  brave({ body: {} });
  await expect(
    runTool(searchWeb, { query: "anything" }, createToolContext({ env: {} })),
  ).rejects.toThrow(/BRAVE_API_KEY/);
});
