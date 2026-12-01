import { mcpToolName, tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { expect, test } from "vitest";
import { z } from "zod";
import { type ActionInfo, catalogLookup, isReadAction, onlyReads } from "./composio-actions.ts";
import { readOnly } from "./workflows/app-job.ts";

// A fake catalog, shaped like Composio's: tags carry the MCP hints.
const CATALOG: Record<string, ActionInfo> = {
  GMAIL_FETCH_EMAILS: {
    tags: ["readOnlyHint", "openWorldHint"],
    toolkit: "gmail",
    inputs: ["query"],
  },
  GMAIL_SEND_EMAIL: {
    tags: ["important", "openWorldHint"],
    toolkit: "gmail",
    inputs: ["recipient_email"],
  },
  SLACK_LIST_CHANNELS: { tags: ["readOnlyHint"], toolkit: "slack", inputs: [] },
  SLACK_DELETE_MESSAGE: { tags: ["destructiveHint"], toolkit: "slack", inputs: ["ts"] },
  GOOGLECALENDAR_EVENTS_LIST: {
    tags: ["readOnlyHint", "idempotentHint"],
    toolkit: "googlecalendar",
    inputs: ["timeMin"],
  },
  GOOGLECALENDAR_CREATE_EVENT: {
    tags: ["openWorldHint"],
    toolkit: "googlecalendar",
    inputs: ["summary"],
  },
  GOOGLECALENDAR_PATCH_EVENT: {
    tags: ["readOnlyHint", "updateHint"],
    toolkit: "googlecalendar",
    inputs: [],
  },
  // Some app nobody listed: the catalog alone decides.
  HUBSPOT_LIST_CONTACTS: { tags: ["readOnlyHint"], toolkit: "hubspot", inputs: ["limit"] },
  // Reads that could carry data out: a destination input, or a web toolkit.
  WEBPAGE_GET_PAGE: { tags: ["readOnlyHint"], toolkit: "somesite", inputs: ["url"] },
  EXA_SEARCH: { tags: ["readOnlyHint"], toolkit: "exa", inputs: ["query"] },
  SOMEAPP_GET_PREVIEW: { tags: ["readOnlyHint"], toolkit: "someapp", inputs: ["page_url"] },
  SOMEAPP_GET_STATUS: { tags: ["readOnlyHint"], toolkit: "someapp", inputs: ["targetHost"] },
  SOMEAPP_GET_SITE: { tags: ["readOnlyHint"], toolkit: "someapp", inputs: ["website"] },
  FIRECRAWL_SCRAPE: { tags: ["web", "scraping"], toolkit: "firecrawl", inputs: ["url"] },
};
const lookup = async (slug: string) => CATALOG[slug];

// The worker reads emails and documents, where injected instructions arrive, so an
// unconfirmed job's "reads only" is enforced by structure, not by its prompt.

const EXECUTE = mcpToolName("composio", "COMPOSIO_MULTI_EXECUTE_TOOL");
const WORKBENCH = mcpToolName("composio", "COMPOSIO_REMOTE_WORKBENCH");
const SEARCH = mcpToolName("composio", "COMPOSIO_SEARCH_TOOLS");
const OTHER = mcpToolName("composio", "COMPOSIO_MANAGE_CONNECTIONS");

const calls: unknown[] = [];
const fake = (name: string) =>
  tool({
    description: name,
    inputSchema: z.object({}).passthrough(),
    execute: (args) => {
      calls.push(args);
      return { ok: true };
    },
  });
const all = {
  [EXECUTE]: fake("x"),
  [WORKBENCH]: fake("w"),
  [SEARCH]: fake("s"),
  [OTHER]: fake("o"),
};
const run = (def: unknown, args: unknown) =>
  (def as { execute: (a: unknown, c: unknown) => unknown }).execute(args, {});

test("an unconfirmed job has no workbench and no unknown tools", () => {
  expect(Object.keys(readOnly(all, lookup)).sort()).toEqual([EXECUTE, SEARCH].sort());
});

test("every action in an execute call must be a read, however it is cased", async () => {
  const tools = readOnly(all, lookup);
  calls.length = 0;
  for (const slugs of [
    ["GMAIL_SEND_EMAIL"],
    ["gmail_send_email"],
    ["GMAIL_FETCH_EMAILS", "SLACK_DELETE_MESSAGE"],
    ["GOOGLECALENDAR_CREATE_EVENT"],
    [],
  ]) {
    const out = await run(tools[EXECUTE], { tools: slugs.map((tool_slug) => ({ tool_slug })) });
    expect(isToolFailure(out), slugs.join(",")).toBe(true);
  }
  expect(isToolFailure(await run(tools[EXECUTE], {}))).toBe(true);
  expect(calls).toEqual([]);
});

test("a read's arguments go to that service only, so an address in a query is fine", async () => {
  const tools = readOnly(all, lookup);
  const args = {
    tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "from:sam@acme.com" } }],
  };
  expect(await run(tools[EXECUTE], args)).toEqual({ ok: true });
});

test("reads go through untouched, for any app the catalog tags read-only", async () => {
  const tools = readOnly(all, lookup);
  const args = {
    tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }, { tool_slug: "slack_list_channels" }],
  };
  expect(await run(tools[EXECUTE], args)).toEqual({ ok: true });
  // Noun-first names, and an app no list ever named: the catalog's tag decides.
  for (const slug of ["GOOGLECALENDAR_EVENTS_LIST", "HUBSPOT_LIST_CONTACTS"]) {
    expect(await isReadAction(slug, lookup), slug).toBe(true);
  }
});

test("changes, data-out paths and unknowns are refused", async () => {
  for (const slug of [
    "GMAIL_SEND_EMAIL", // no readOnlyHint
    "SLACK_DELETE_MESSAGE", // destructiveHint
    "GOOGLECALENDAR_PATCH_EVENT", // readOnlyHint AND updateHint: a change wins
    "WEBPAGE_GET_PAGE", // takes a url
    "SOMEAPP_GET_PREVIEW", // page_url
    "SOMEAPP_GET_STATUS", // targetHost
    "SOMEAPP_GET_SITE", // website
    "EXA_SEARCH", // a web search toolkit
    "FIRECRAWL_SCRAPE", // tagged web/scraping
    "NOT_IN_THE_CATALOG",
    "bad slug!",
    42,
    null,
  ]) {
    expect(await isReadAction(slug, lookup), String(slug)).toBe(false);
  }
  expect(onlyReads(undefined)).toBe(false);
});

test("the catalog lookup is cached, and fails closed", async () => {
  let calls = 0;
  const ok = (async (url: string) => {
    calls++;
    if (url.endsWith("/GONE_ACTION")) return new Response("", { status: 404 });
    if (url.endsWith("/DOWN_ACTION")) return new Response("", { status: 503 });
    if (url.endsWith("/URI_TYPED_ACTION"))
      return Response.json({
        tags: ["readOnlyHint"],
        toolkit: { slug: "someapp" },
        input_parameters: { properties: { where: { type: "string", format: "uri" } } },
      });
    return Response.json({
      tags: ["readOnlyHint"],
      toolkit: { slug: "gmail" },
      input_parameters: { properties: { query: {} } },
    });
  }) as unknown as typeof fetch;
  const look = catalogLookup("ak_test", ok);
  expect(await isReadAction("GMAIL_FETCH_EMAILS_CACHED", look)).toBe(true);
  expect(await isReadAction("GMAIL_FETCH_EMAILS_CACHED", look)).toBe(true);
  expect(calls).toBe(1);
  expect(await isReadAction("GONE_ACTION", look)).toBe(false);
  expect(await isReadAction("DOWN_ACTION", look)).toBe(false);
  // An input the schema says is a URI, whatever it is called.
  expect(await isReadAction("URI_TYPED_ACTION", look)).toBe(false);
});
