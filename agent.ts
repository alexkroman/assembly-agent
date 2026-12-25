import { agent, sessionClientId } from "@alexkroman1/aai";
import { llm } from "@alexkroman1/aai/llm";
import { sessionContext } from "#src/context.ts";
import { routes } from "#src/routes.ts";
import {
  alert,
  appEvent,
  appJob,
  artifact,
  call,
  emailResult,
  memorize,
  remind,
  research,
} from "#src/shared.ts";

// The whole agent: this file and `system-prompt.md` beside it, which is found
// by WHERE IT SITS rather than imported.
//
// The all-AssemblyAI cascaded pipeline, billed to ASSEMBLYAI_API_KEY: STT,
// turn-taking and the voice (ASSEMBLYAI_TTS_DEFAULT_VOICE) are the SDK's defaults.
export default agent({
  name: "Home Speaker",
  // One line for whoever is reading a LIST of agents — `aai list`, a registry
  // page, the studio's picker. Never the model: what the model is told is
  // `system-prompt.md`, beside this file.
  listing: "Voice assistant: one orb, one long conversation",
  // The first thing a caller hears. Without one the agent waits for them to
  // speak, which on a phone call reads as a dead line.
  greeting: "Hi, what can I do for you?",
  // Said when a turn's model call fails even after the runtime's own retries (two, with
  // backoff). The default, "could you say that again?", blames their words: in production
  // (2026-12-03) the gateway was down for about 40 seconds and they heard it four times running.
  errorPhrase: "Sorry, I'm having trouble thinking right now. Give me a moment, then try again.",
  // The LLM Gateway model in place of the SDK's default (STT and TTS stay the defaults).
  // AssemblyAI's own Gemma host: unlisted in /v1/models (it was "gemma-4-31b-general" until
  // the gateway renamed it on 2026-12-09, which failed every turn). The listed
  // "gemma-4-31b" is Bedrock: same weights, about twice the time to first token (~0.65 s vs
  // ~0.3 s, measured 2026-12-09) and not streamed. Not in the SDK's model table, so it
  // passes through as a plain id with gemma-4-31b's context window. Only on the gateway's
  // us-east-1 endpoint: the default one answers this model 503.
  llm: llm({
    provider: "assemblyai",
    model: "assemblyai-gemma-4-31b",
    contextWindow: 256_000,
    baseUrl: "https://llmgw.use1.assemblyai.com/v1",
  }),
  // Host-side tools, enabled by name. Setting this REPLACES the default
  // (`["think"]`), so `think` is listed to keep it. `open_meteo`, `calculate`
  // and `visit_webpage` are keyless; the rest read their keys from `.env`.
  // No `run_code`: it runs only in a Deno sandbox (AAI_RUN_CODE=deno), which a plain
  // Node deploy doesn't have, so every call was a refusal. No `text_me`: it can only text the server owner's number, and every user shares this
  // server. Texts go to the user's own verified phone, from a run (workflows/text.ts).
  // "near me" and "the weather" mean the user's saved home_address (context.ts).
  // No `brave_search`: tools/search_web.ts searches on the same key, with rules for when
  // and how to search and results that name their site and date. The runs keep the builtin.
  builtinTools: ["think", "open_meteo", "google_places", "calculate", "visit_webpage"],
  // Reminders (tools/remind_me.ts): a durable run per reminder that sleeps until it is due
  // and queues it for the live agent to say (notices.ts). Under `aai dev` without a
  // DATABASE_URL a pending reminder lives only as long as the dev server.
  // Deep research (tools/deep_research.ts): minutes of searching and reading, so a run
  // that queues a summary for the agent when it is done, and texts the report if asked.
  // After-the-conversation memory (workflows/memorize.ts), the "dream": the session goes
  // into today's daily note and what lasts into MEMORY.md (memory.ts).
  // The household's apps (apps.ts, watches.ts), all as runs because a Composio action is
  // round trips too slow for a turn: appJob does every app task and says the answer,
  // appEvent judges and says an event from a watched app, emailResult sends email_me.
  // Artifacts (artifacts.ts, tools/create_artifact.ts): a page, document or file built by a
  // run with web search, saved for the page to open, and announced when it's ready.
  workflows: {
    remind,
    alert,
    research,
    memorize,
    call,
    appEvent,
    appJob,
    emailResult,
    artifact,
  },
  // Whose runs a session's are: the signed-in user's (their ?client= id, which server.mjs
  // sets from their sign-in, so it is proved, never typed). A tool's keyless start files
  // under it and its "session" reads find it, so a reminder set on one visit is listed,
  // cancelled and shown in the page's Running panel (clientRunsRoutes) on the next.
  workflowKey: (ctx) => sessionClientId(ctx),
  // Every connect of a user (their ?client= id, set by server.mjs from their sign-in) is
  // ONE long conversation: the SDK replays the last few hours verbatim, and this adds
  // their memory files (context.ts). Fixed for the session.
  sessionContext: ({ sessionId, clientId, env, signal }) =>
    sessionContext({ sessionId, clientId, env, signal }),
  // The page's API: profile, memory files, sessions, running tasks, apps (routes.ts),
  // served under /api, every route scoped to the signed-in user.
  routes,
  // Deduped by session AND watermark: a session resumed and hung up again is memorized
  // from where the last run stopped, and a repeated end of the same stretch starts no
  // second run (a `key` only labels runs; it is `dedupeKey` that makes a start a no-op).
  onSessionEnd: async ({ sessionId, clientId, workflows, lastEventIndex }) => {
    if (!clientId || lastEventIndex < 0) return;
    const watermark = `${sessionId}:${lastEventIndex}`;
    await workflows.start(
      memorize,
      { clientId, sessionId, throughEvent: lastEventIndex },
      { key: watermark, dedupeKey: watermark },
    );
  },
  // Declared so a deploy refuses to start without them rather than the tools
  // apologizing on every call.
  requiredEnv: [
    // The profile, history, reminders and calls (supabase.ts): every session start reads them.
    "SUPABASE_URL",
    "SUPABASE_SECRET_KEY",
    "BRAVE_API_KEY",
    "GOOGLE_PLACES_API_KEY",
    "TEXTBELT_KEY",
    // Each user's apps (apps.ts): app_task's runs (Composio over MCP) and the page's Apps.
    "COMPOSIO_API_KEY",
  ],
});
