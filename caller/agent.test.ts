/** The def a DEPLOYED agent runs: authored, plus `tools/` and `system-prompt.md`. */
import deployedDef from "virtual:aai/agent";
import {
  expectDeployable,
  type FetchRouteRequest,
  fireEvent,
  sessionEvent,
} from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { describe, expect, test, vi } from "vitest";
import agentDef from "./agent.ts";
import { markAsked, markReported, ownerUpdate } from "./call.ts";

// What the evals can't reach. An eval session isn't claimed the way a real connection is,
// so `ctx.speech` from an events handler is dropped there: the owner-update relay is
// pinned here instead, through the deployed handler with a fake line.

const env = { SUPABASE_URL: "http://supabase.test", SUPABASE_SECRET_KEY: "sb-test" };
const SESSION = "sess_1";

/** The calls row the relay reads and claims, and every write it gets. */
function calls(row: { updates_said: number; owner_updates: { text: string }[] }) {
  const patches: { path: string; body: unknown }[] = [];
  installStubFetchRoutes({
    "supabase.test": ({ url, method, body }: FetchRouteRequest) => {
      const path = decodeURIComponent(new URL(url).pathname + new URL(url).search).replace(
        "/rest/v1",
        "",
      );
      if (method === "POST") return { body: null };
      if (method === "GET") return { body: [{ id: "call_1", owner_name: "Sam", ...row }] };
      const parsed = typeof body === "string" ? JSON.parse(body) : body;
      patches.push({ path, body: parsed });
      // Conditional, like PostgREST: the row only comes back when the guard still holds.
      const guard = Number(/updates_said=eq\.(\d+)/.exec(path)?.[1]);
      if (guard !== row.updates_said) return { body: [] };
      row.updates_said = (parsed as { updates_said: number }).updates_said;
      return { body: [{ id: "call_1" }] };
    },
  });
  return { row, patches };
}

/** A line that takes (or can't take) what the agent is asked to say, recording it. */
function line(takes: boolean) {
  const announced: string[] = [];
  const cut: number[] = [];
  const speech = {
    // The caller never says fixed text: everything is worded by its agent.
    say: () => {
      throw new Error("the caller never uses say");
    },
    announce: (instruction: string) => {
      announced.push(instruction);
      return takes;
    },
    interrupt: () => {
      cut.push(announced.length);
      return true;
    },
  };
  return { announced, cut, speech };
}

const heard = (speech: ReturnType<typeof line>["speech"]) =>
  fireEvent(agentDef, sessionEvent("userTranscript.committed", { text: "Sure, take your time." }), {
    sessionId: SESSION,
    env,
    speech,
  });

describe("the calling agent", () => {
  test("is deployable, answers Twilio, and has exactly its three tools", () => {
    expectDeployable(agentDef);
    expect(agentDef.telephony).toEqual(["twilio"]);
    expect(deployedDef.builtinTools ?? []).toEqual([]);
    expect(Object.keys(deployedDef.tools ?? {}).sort()).toEqual([
      "ask_owner",
      "hang_up",
      "report_outcome",
    ]);
    // Every tool the prompt names is one it has.
    for (const name of String(deployedDef.systemPrompt).match(/\b[a-z]+_[a-z_]+\b/g) ?? [])
      expect(Object.keys(deployedDef.tools ?? {}), name).toContain(name);
  });

  test("an owner's update is the agent's next turn, cutting the reply in flight", async () => {
    const db = calls({ updates_said: 0, owner_updates: [{ text: "9 PM is fine, book it." }] });
    const { announced, cut, speech } = line(true);
    await heard(speech);
    await vi.waitFor(() => expect(announced).toHaveLength(1));
    expect(announced).toEqual([ownerUpdate("Sam", ["9 PM is fine, book it."])]);
    expect(cut, "cut before it was asked").toEqual([0]);
    expect(db.row.updates_said).toBe(1);
    // Relayed once: the next turn has nothing new to say.
    await heard(speech);
    await new Promise((r) => setTimeout(r, 20));
    expect(announced).toHaveLength(1);
  });

  test("one the session couldn't take gives its claim back, so the next turn relays it", async () => {
    const db = calls({ updates_said: 0, owner_updates: [{ text: "Four works." }] });
    const refused = line(false);
    await heard(refused.speech);
    await vi.waitFor(() => expect(db.patches).toHaveLength(2));
    expect(db.row.updates_said, "released").toBe(0);
    const taken = line(true);
    await heard(taken.speech);
    await vi.waitFor(() => expect(taken.announced).toHaveLength(1));
    expect(taken.announced[0]).toContain("- Four works.");
    expect(db.row.updates_said).toBe(1);
  });

  test("two turns finishing at once relay an update only once", async () => {
    calls({ updates_said: 0, owner_updates: [{ text: "Make it outdoors." }] });
    const { announced, speech } = line(true);
    await Promise.all([heard(speech), heard(speech)]);
    await new Promise((r) => setTimeout(r, 30));
    expect(announced).toHaveLength(1);
  });

  test("the agent is asked to pass every update on in its own words, keeping the facts", () => {
    const asked = ownerUpdate("Sam", ["Four works.", "Make it outdoors."]);
    expect(asked).toMatch(/^Sam just sent you an update/);
    expect(asked).toMatch(/in your own words/);
    expect(asked).toMatch(/keeping every name, number, time and place exactly/);
    expect(asked.split("\n").slice(1)).toEqual(["- Four works.", "- Make it outdoors."]);
    expect(ownerUpdate("", ["x"])).toMatch(/^The person you're calling for just sent/);
  });

  test("they hang up mid-question: the open question is recorded as the outcome", async () => {
    const db = calls({ updates_said: 0, owner_updates: [] });
    const end = agentDef.onSessionEnd as (e: unknown) => Promise<void>;
    markAsked("sess_open", "They only have 9 PM. Is 9 OK?");
    await end({ sessionId: "sess_open", env });
    expect(db.patches.at(-1)?.body).toMatchObject({
      status: "ended",
      outcome:
        "They hung up while I was checking with you: They only have 9 PM. Is 9 OK? Nothing was settled.",
    });
    // A reported call keeps its own outcome: the hang-up only marks it ended.
    markAsked("sess_done", "Is 9 OK?");
    markReported("sess_done");
    await end({ sessionId: "sess_done", env });
    expect(db.patches.at(-1)?.body).not.toHaveProperty("outcome");
  });
});
