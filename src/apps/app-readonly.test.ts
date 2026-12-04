import { isToolFailure, mcpToolName, tool } from "@alexkroman1/aai";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { beforeEach, expect, test } from "vitest";
import { z } from "zod";
import { apps } from "./apps.ts";

// The worker reads emails and documents, where injected instructions arrive, so an
// unconfirmed job's "reads only" is enforced by structure, not by its prompt: the SDK's
// `apps.readOnlyTools` (workflows/app-job.ts `worker`), deciding from Composio's own
// catalog. The rule itself (hints, destination inputs, web toolkits, failing closed) is
// the SDK's and tested there; these pin that OUR client and tool names reach it.

/** Composio's catalog entries, as GET /api/v3/tools/<slug> answers them. */
const CATALOG: Record<string, { tags: string[]; toolkit: string; inputs: string[] }> = {
  GMAIL_FETCH_EMAILS: { tags: ["readOnlyHint"], toolkit: "gmail", inputs: ["query"] },
  GMAIL_SEND_EMAIL: { tags: ["openWorldHint"], toolkit: "gmail", inputs: ["recipient_email"] },
  SLACK_LIST_CHANNELS: { tags: ["readOnlyHint"], toolkit: "slack", inputs: [] },
  SLACK_DELETE_MESSAGE: { tags: ["destructiveHint"], toolkit: "slack", inputs: ["ts"] },
  GOOGLECALENDAR_EVENTS_LIST: { tags: ["readOnlyHint"], toolkit: "googlecalendar", inputs: [] },
  WEBPAGE_GET_PAGE: { tags: ["readOnlyHint"], toolkit: "somesite", inputs: ["url"] },
};

beforeEach(() => {
  calls.length = 0;
  installStubFetchRoutes({
    "backend.composio.dev": ({ url }) => {
      const slug = decodeURIComponent(new URL(url).pathname.split("/").at(-1) ?? "");
      const entry = CATALOG[slug];
      if (!entry) return { status: 404, body: {} };
      return {
        body: {
          slug,
          tags: entry.tags,
          toolkit: { slug: entry.toolkit },
          input_parameters: { properties: Object.fromEntries(entry.inputs.map((n) => [n, {}])) },
        },
      };
    },
  });
});

const ctx = { env: { COMPOSIO_API_KEY: "ak_test" } };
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
  expect(new Set(Object.keys(apps.readOnlyTools(ctx, all)))).toEqual(new Set([EXECUTE, SEARCH]));
});

test("every action in an execute call must be a read, however it is cased", async () => {
  const tools = apps.readOnlyTools(ctx, all);
  for (const slugs of [
    ["GMAIL_SEND_EMAIL"],
    ["gmail_send_email"],
    ["GMAIL_FETCH_EMAILS", "SLACK_DELETE_MESSAGE"],
    ["WEBPAGE_GET_PAGE"], // a "read" that fetches wherever it is told
    ["NOT_IN_THE_CATALOG"],
    [],
  ]) {
    const out = await run(tools[EXECUTE], { tools: slugs.map((tool_slug) => ({ tool_slug })) });
    expect(isToolFailure(out), slugs.join(",")).toBe(true);
  }
  expect(isToolFailure(await run(tools[EXECUTE], {}))).toBe(true);
  expect(calls).toEqual([]);
});

test("reads go through, for any app the catalog tags read-only", async () => {
  const tools = apps.readOnlyTools(ctx, all);
  const args = {
    tools: [
      { tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "from:sam@acme.com" } },
      { tool_slug: "slack_list_channels" },
      { tool_slug: "GOOGLECALENDAR_EVENTS_LIST" },
    ],
  };
  expect(await run(tools[EXECUTE], args)).toEqual({ ok: true });
  expect(calls).toHaveLength(1);
});

test("a result parked for a workbench tells the read-only worker to ask for less, once", async () => {
  const parked = {
    content: [
      { type: "text", text: '{"data":{"remote_file_info":{"file_path":"/mnt/files/x.json"}}}' },
    ],
    isError: false,
  };
  const inline = { content: [{ type: "text", text: '{"data":{"messagesUnread":12}}' }] };
  const reading = { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS" }] };
  const answering = (result: unknown) =>
    apps.readOnlyTools(ctx, {
      [EXECUTE]: tool({
        description: "x",
        inputSchema: z.object({}).passthrough(),
        execute: () => result,
      }),
      [SEARCH]: fake("s"),
    });
  const out = (await run(answering(parked)[EXECUTE], reading)) as typeof parked;
  expect(out.content.slice(0, 1)).toEqual(parked.content);
  expect(out.content).toHaveLength(2);
  expect(out.content[1]?.text).toMatch(/no workbench.*Ask again for less/);
  expect(await run(answering(inline)[EXECUTE], reading)).toEqual(inline);
});
