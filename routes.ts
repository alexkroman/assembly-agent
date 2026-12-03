import {
  type ClientRunsRoutesOptions,
  clientRunsRoutes,
  type RouteContext,
  type RouteHandler,
  type RouteRequest,
  route,
  routeError,
} from "@alexkroman1/aai";
import {
  composioTriggerText,
  composioWebhookRoute,
  isTimeZone,
} from "@alexkroman1/aai/experimental";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { MIN_APP_SEARCH } from "./app-search.ts";
import { apps } from "./apps.ts";
import { deleteArtifact, listArtifacts } from "./artifacts.ts";
import { geocode } from "./google.ts";
import {
  deleteFile,
  FILE_PURPOSE,
  isDailyPath,
  isMemoryPath,
  listFiles,
  MAX_DAILY_CHARS,
  maxChars,
  readFile,
  writeFile,
} from "./memory.ts";
import { normalizeEmail, owned, readProfile, writeProfile } from "./profile.ts";
import { appEvent } from "./shared.ts";
import { deleteDayLines } from "./turns.ts";
import { MAX_EVENT_CHARS, unwatch, watches, watchFor } from "./watches.ts";

// The agent's own JSON endpoints under /api (agent.ts `routes`): the user's profile, the
// context each session started with and the compacted history behind it, the runs going
// on for them, and their apps. The page holds no keys, so everything goes through here.
//
// Every route is per user: server.mjs signs each request in and sets ?client= to the
// signed-in user's id, overwriting whatever the browser sent, so `req.clientId` is who
// is asking. Nothing here returns a key, and the phone number only as its last digits.
//
// A request the page got wrong (a bad body, no ?client=) is answered 400 with the reason:
// by `route()` at the door, or by a `routeError` thrown inside.

/** Sessions listed for the page to pick from, newest first. */
export const MAX_LISTED_SESSIONS = 50;

/** Finished runs stay in GET /api/tasks this long, so a reminder that just rang shows it. */
export const RECENTLY_FINISHED_MS = 10 * 60 * 1000;

/** A memory file's path from the request, or a 400. */
function memoryPath(raw: string | undefined): string {
  const path = (raw ?? "").trim();
  if (!isMemoryPath(path)) throw routeError(400, "not a memory file");
  return path;
}

/** An app's slug from the path, e.g. `gmail`: Composio's toolkit names. */
function app(req: Pick<RouteRequest, "params">): string {
  const slug = req.params.app ?? "";
  if (!/^[a-z0-9_-]{1,64}$/.test(slug)) throw routeError(400, "not an app name");
  return slug;
}

/** Optional text up to `max` characters, trimmed; absent or null is left alone. */
const text = (max: number) => z.string().max(max).trim().nullish();

/**
 * GET /api/tasks' choices over the SDK's clientRunsRoutes (the list, the recent
 * window, the spoken failure reason and the cancel that only reaches this speaker's own
 * runs are the SDK's).
 */
export const RUNNING: ClientRunsRoutesOptions = {
  recentMs: RECENTLY_FINISHED_MS,
  // An app event that wasn't one they wanted was judged and dropped: not a task.
  include: (r) =>
    !(
      r.workflow === "appEvent" &&
      r.status === "completed" &&
      (r.output as { told?: unknown } | undefined)?.told !== true
    ),
  // Research and app jobs narrate their progress; nothing else does.
  progressFor: (r) => r.workflow === "research" || r.workflow === "appJob",
  // A call's run completes whether or not the call happened: what the speaker said about
  // it ("Luigi's didn't answer") is its result.
  detail: (r) => {
    const said =
      r.status === "completed" && r.workflow === "call"
        ? (r.output as { said?: unknown } | undefined)?.said
        : undefined;
    return typeof said === "string" ? said : undefined;
  },
};

async function profileView(ctx: RouteContext, clientId: string) {
  const p = await readProfile(owned(ctx, clientId));
  return {
    name: p.name ?? "",
    home_address: p.home_address ?? "",
    phone_last4: p.phone ? p.phone.slice(-4) : "",
    email: p.email ?? "",
  };
}

export const routes: Record<string, RouteHandler> = {
  // --- The profile: the one address everything uses --------------------------
  // A finished job's answer (or a due reminder), said INSIDE their live conversation:
  // the page hands over a notice that arrived while the orb was live (ui/use-orb.ts), and
  // the live agent says it verbatim and keeps it in the history, so "move it to four"
  // works next. Only into one of THIS user's own sessions: ctx.speech reaches a call only
  // for the request's own ?client= (forced by server.mjs), and the id is checked against
  // their transcript too.
  "POST /say": route({
    body: z.object({ sessionId: z.string().max(100), text: z.string().trim().min(1).max(2000) }),
    requireClient: true,
    handler: async ({ body, clientId }, ctx) => {
      const { sessions } = await ctx.clientTranscript(clientId);
      if (!sessions.some((s) => s.sessionId === body.sessionId)) return { said: false };
      const speech = ctx.speech(body.sessionId);
      if (!speech) return { said: false };
      speech.say(body.text);
      return { said: true };
    },
  }),

  // The page's browser zone, sent on every load (client.tsx): what "at five" and "now"
  // mean for this user. Written only when it changed.
  "PUT /timezone": route({
    body: z.object({ timezone: z.string().max(64) }),
    requireClient: true,
    handler: async ({ body, clientId }, ctx) => {
      if (!isTimeZone(body.timezone)) throw routeError(400, "not a time zone");
      const me = owned(ctx, clientId);
      if ((await readProfile(me)).timezone !== body.timezone) {
        await writeProfile(me, { timezone: body.timezone });
      }
      return { timezone: body.timezone };
    },
  }),
  "GET /profile": route({
    requireClient: true,
    handler: (req, ctx) => profileView(ctx, req.clientId),
  }),
  "PUT /profile": route({
    body: z.object({ name: text(80), home_address: text(300), email: text(254) }),
    requireClient: true,
    handler: async ({ body, clientId }, routeCtx) => {
      const { name, home_address: address, email } = body;
      // Validate and geocode first, then ONE write: a bad field saves nothing.
      const fields: Parameters<typeof writeProfile>[1] = {};
      if (name != null) fields.name = name || null;
      if (email != null) {
        const valid = email ? normalizeEmail(email) : null;
        if (valid === undefined) throw routeError(400, "That isn't an email address.");
        fields.email = valid;
      }
      if (address === "") Object.assign(fields, { home_address: null, home_coords: null });
      else if (address != null) {
        // As update_profile saves it: Google's formatting, so a wrong match is visible.
        const found = await geocode(address, routeCtx);
        if (isToolFailure(found))
          throw routeError(400, `Couldn't find that address: ${found.error}`);
        fields.home_address = found.formattedAddress;
        fields.home_coords = `${found.latitude},${found.longitude}`;
      }
      await writeProfile(owned(routeCtx, clientId), fields);
      return await profileView(routeCtx, clientId);
    },
  }),

  // --- Memory: the Markdown files (memory.ts), read and edited on the page ---------------
  "GET /memory": route({
    requireClient: true,
    handler: async (req, ctx) => ({
      files: await listFiles(owned(ctx, req.clientId)),
      purposes: FILE_PURPOSE,
    }),
  }),
  "GET /memory/file": route({
    requireClient: true,
    handler: async (req, ctx) => {
      const file = await readFile(owned(ctx, req.clientId), memoryPath(req.query.path));
      if (!file) throw routeError(404, "no such file");
      return file;
    },
  }),
  "PUT /memory/file": route({
    body: z.object({ path: z.string().max(60), content: z.string().max(MAX_DAILY_CHARS) }),
    requireClient: true,
    handler: async (req, ctx) => {
      const path = memoryPath(req.body.path);
      if (req.body.content.length > maxChars(path)) {
        throw routeError(400, `${path} is limited to ${maxChars(path)} characters`);
      }
      await writeFile(owned(ctx, req.clientId), path, req.body.content);
      return { saved: true };
    },
  }),
  "DELETE /memory/file": route({
    requireClient: true,
    handler: async (req, ctx) => {
      const path = memoryPath(req.query.path);
      const me = owned(ctx, req.clientId);
      await deleteFile(me, path);
      // A day's note deleted is that day forgotten: its searchable lines go with it.
      if (isDailyPath(path)) await deleteDayLines(me, path);
      return { deleted: true };
    },
  }),

  // --- Sessions: every conversation this speaker has had, to continue any of them --------
  "GET /sessions": route({
    requireClient: true,
    handler: async (req, ctx) => {
      const { sessions } = await ctx.clientTranscript(req.clientId);
      return {
        sessions: sessions
          .map((s) => {
            const said = s.messages.filter((m) => m.role === "user" && m.text.trim());
            return {
              sessionId: s.sessionId,
              startedAt: new Date(s.startedAt).getTime(),
              preview: (said[0]?.text ?? "").slice(0, 120),
              turns: said.length,
            };
          })
          .filter((s) => s.turns > 0)
          .sort((a, b) => b.startedAt - a.startedAt)
          .slice(0, MAX_LISTED_SESSIONS),
      };
    },
  }),

  // --- Running: this speaker's reminders, research, calls and app jobs -------------------
  // GET /tasks answers { runs } oldest first; DELETE /tasks/:runId cancels one, 404 unless
  // it is keyed by this ?client= (every run a tool starts for a speaker is).
  ...clientRunsRoutes(RUNNING),

  // --- Artifacts: what the assistant built for them (artifacts.ts) -----------------------
  // Listed here without content; each file is opened at /artifacts/<slug>.<ext>, which
  // server.mjs serves to its owner under a sandboxing CSP (it is model-written).
  "GET /artifacts": route({
    requireClient: true,
    handler: async (req, ctx) => ({ artifacts: await listArtifacts(owned(ctx, req.clientId)) }),
  }),
  "DELETE /artifacts/:slug": route({
    requireClient: true,
    handler: async (req, ctx) => ({
      deleted: await deleteArtifact(owned(ctx, req.clientId), req.params.slug ?? ""),
    }),
  }),

  // --- Apps: the accounts this speaker acts on (apps.ts, Composio) -----------------------
  // Connected ones, or the catalog matching ?search=.
  "GET /apps": route({
    requireClient: true,
    handler: async (req, ctx) => {
      const search = req.query.search?.trim().slice(0, 100);
      // Composio refuses a search under MIN_APP_SEARCH characters: nothing matches yet.
      if (search && search.length < MIN_APP_SEARCH) return { apps: [] };
      return {
        apps: await apps.listApps(ctx, req.clientId, search ? { search } : { connectedOnly: true }),
      };
    },
  }),
  // Composio's hosted Connect Link for one app. The page opens it and comes back to
  // `returnTo`, its own address.
  "POST /apps/:app/connect": route({
    body: z.object({
      returnTo: z
        .string()
        .trim()
        .max(2000)
        .regex(/^https?:\/\//, "returnTo: the page's http(s) address"),
    }),
    requireClient: true,
    handler: async (req, ctx) => ({
      url: await apps.connectLink(ctx, req.clientId, app(req), req.body.returnTo),
    }),
  }),
  "DELETE /apps/:app": route({
    requireClient: true,
    handler: async (req, ctx) => ({
      disconnected: await apps.disconnect(ctx, req.clientId, app(req)),
    }),
  }),
  // What the speaker was asked to tell them about (watches.ts), and stopping one.
  "GET /watches": route({
    requireClient: true,
    handler: async (req, ctx) => ({
      watches: (await watches(ctx, req.clientId)).map((w) => ({
        id: w.trigger_id,
        app: w.app,
        instruction: w.instruction,
        createdAt: w.created_at,
      })),
    }),
  }),
  "DELETE /watches/:id": route({
    requireClient: true,
    handler: async (req, ctx) => ({
      stopped: await unwatch(ctx, req.clientId, req.params.id ?? ""),
    }),
  }),

  // --- Composio's webhook: events from watched apps --------------------------------------
  // Not the page's: Composio POSTs every trigger event here (watches.ts), signed with the
  // project's webhook secret (COMPOSIO_WEBHOOK_SECRET). The one route a stranger can
  // reach on a hosted server, so nothing happens before the signature checks out, and
  // only a trigger event reaches the handler (other project events, a connection
  // expiring, are acknowledged { ignored: <type> }): composioWebhookRoute. An event only
  // counts when its trigger is a watch of the user it claims to be for. A redelivery is
  // the same run: the event id is its dedupe key.
  "POST /composio/webhook": composioWebhookRoute({}, async (event, ctx) => {
    const w = await watchFor(ctx, event);
    if (!w) return { ignored: "no such watch" };
    await ctx.workflows.start(
      appEvent,
      {
        clientId: w.client_id,
        instruction: w.instruction,
        app: w.app,
        trigger: w.trigger_slug,
        // Compacted and capped: the rest of an event is HTML and headers.
        event: composioTriggerText(event.data, { maxChars: MAX_EVENT_CHARS }),
      },
      { key: w.client_id, dedupeKey: event.id, label: w.instruction },
    );
    return { started: true };
  }),
};
