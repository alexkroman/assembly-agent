import { tool } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { expect, test } from "vitest";
import { z } from "zod";
import { readOnly, WRITE_ACTION } from "./workflows/app-job.ts";

// The worker reads emails and documents, where injected instructions arrive, so the
// "only change things they confirmed" rule is enforced in code, not by its prompt.

const calls: unknown[] = [];
const execute = tool({
  description: "Composio's multi-execute",
  inputSchema: z.object({ tools: z.array(z.object({ tool_slug: z.string() })) }),
  execute: (args) => {
    calls.push(args);
    return { ok: true };
  },
});
const run = (def: unknown, args: unknown) =>
  (def as { execute: (a: unknown, c: unknown) => unknown }).execute(args, {});

test("write-class actions are refused without confirmation, in any tool's arguments", async () => {
  const tools = readOnly({ execute });
  for (const slug of [
    "GMAIL_SEND_EMAIL",
    "SLACK_DELETE_MESSAGE",
    "GOOGLECALENDAR_CREATE_EVENT",
    "GMAIL_FORWARD_MESSAGE",
    "NOTION_UPDATE_PAGE",
  ]) {
    const out = await run(tools.execute, { tools: [{ tool_slug: slug }] });
    expect(isToolFailure(out), slug).toBe(true);
  }
  // A workbench cell names the action in its code.
  const cell = await run(tools.execute, { code: 'run_composio_tool("GMAIL_SEND_EMAIL", {})' });
  expect(isToolFailure(cell)).toBe(true);
  expect(calls).toEqual([]);
});

test("reads go through untouched", async () => {
  const tools = readOnly({ execute });
  for (const slug of ["GMAIL_FETCH_EMAILS", "GOOGLECALENDAR_FIND_EVENT", "SLACK_LIST_CHANNELS"]) {
    expect(await run(tools.execute, { tools: [{ tool_slug: slug }] })).toEqual({ ok: true });
  }
  expect(WRITE_ACTION.test("COMPOSIO_SEARCH_TOOLS")).toBe(false);
});
