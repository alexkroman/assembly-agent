import { mcpToolName, tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { expect, test } from "vitest";
import { z } from "zod";
import { isReadAction, readOnly } from "./workflows/app-job.ts";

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
  expect(Object.keys(readOnly(all)).sort()).toEqual([EXECUTE, SEARCH].sort());
});

test("every action in an execute call must be a read, however it is cased", async () => {
  const tools = readOnly(all);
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
  const tools = readOnly(all);
  const args = {
    tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "from:sam@acme.com" } }],
  };
  expect(await run(tools[EXECUTE], args)).toEqual({ ok: true });
});

test("reads go through untouched", async () => {
  const tools = readOnly(all);
  const args = {
    tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }, { tool_slug: "slack_list_channels" }],
  };
  expect(await run(tools[EXECUTE], args)).toEqual({ ok: true });
  for (const slug of [
    "GOOGLECALENDAR_FIND_EVENT",
    "NOTION_SEARCH_PAGES",
    "GITHUB_GET_A_REPOSITORY",
    "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
    "MICROSOFT_TEAMS_LIST_CHATS",
    // Noun first: Google Calendar's own names.
    "GOOGLECALENDAR_EVENTS_LIST",
    "GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS",
    "GOOGLECALENDAR_LIST_CALENDARS",
    "GOOGLECALENDAR_FIND_FREE_SLOTS",
  ]) {
    expect(isReadAction(slug), slug).toBe(true);
  }
  for (const slug of [
    "GMAIL_REPLY_TO_THREAD",
    "SLACK_POST_MESSAGE",
    "SLACK_LIST_AND_DELETE_MESSAGES",
    "BROWSERLESS_FETCH_URL",
    "SUPABASE_QUERY_DATABASE",
    "GOOGLECALENDAR_EVENTS_DELETE",
    "GOOGLECALENDAR_EVENTS_LIST_AND_DELETE",
    "COMPOSIO_SEARCH_TOOLS",
    "GITHUB_GET_AND_SEND",
    "FIRECRAWL_SEARCH",
    "TAVILY_SEARCH",
    "SERPAPI_SEARCH",
    "X",
    42,
    null,
  ]) {
    expect(isReadAction(slug), String(slug)).toBe(false);
  }
});
