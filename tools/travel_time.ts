import { clockTime, type ToolContext, type ToolFailure, tool, toolFailure } from "@alexkroman1/aai";
import { nextClockTime, spokenWhen } from "@alexkroman1/aai/experimental";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { readProfile, sessionOwner } from "#src/profile.ts";
import {
  askGoogle,
  type Coords,
  geocode,
  home,
  known,
  type Located,
  locate,
  routesApi,
} from "#src/search/google.ts";

// The Places skill's travel half: Google's Routes API (computeRoutes), on the
// `google_places` key (the project needs the Routes API enabled).
//
// google_places already says how long the DRIVE is, right now, from where they are. This
// is for the rest: another way of getting there (walk, bike, transit), another starting
// point ("from home"), another time ("if I leave at five"), and the question people
// actually ask, "when do I need to leave to be there by seven?".
//
// Borrowed from how Muse handles places and time:
// - Anchors before guesses. No origin means where they are now, else home, the way Muse's
//   schedules default to @user.current and fall back to @user.home; "home" is always the
//   saved home, never geocoded as a word.
// - Resolve a place near the anchor, like Muse's geocode with a lat/lon bias: "the Costco"
//   is the one near where the trip starts, and the result names the place it found.
// - Times come from tooling, not the model's arithmetic ("compute dates with real calendar
//   tooling rather than memory"): the model passes the clock time they SAID, and this
//   returns the leave and arrival times already worked out in their time zone.
// - Say back what was resolved (Muse repeats the timezone a job used), and surface a time
//   that can't work rather than quietly moving it: a deadline already out of reach comes
//   back `late`, with the earliest arrival instead.

const MODES = { drive: "DRIVE", walk: "WALK", bike: "BICYCLE", transit: "TRANSIT" } as const;
type Mode = keyof typeof MODES;

/** Rides read aloud: the first few legs are the plan, the rest is detail. */
const MAX_RIDES = 3;
/** A departure this close to now is "now", and traffic this small isn't worth saying. */
const NOW_MS = 2 * 60_000;
const TRAFFIC_WORTH_SAYING_S = 5 * 60;
const METERS_PER_MILE = 1609.344;

const Transit = z.object({
  headsign: z.string().optional(),
  stopDetails: z
    .object({
      departureStop: z.object({ name: z.string().optional() }).optional(),
      departureTime: z.string().optional(),
      arrivalTime: z.string().optional(),
    })
    .optional(),
  transitLine: z
    .object({
      name: z.string().optional(),
      nameShort: z.string().optional(),
      vehicle: z.object({ name: z.object({ text: z.string() }).optional() }).optional(),
    })
    .optional(),
});

const Step = z.object({
  staticDuration: z.string().optional(),
  transitDetails: Transit.optional(),
});
type Step = z.infer<typeof Step>;

const Route = z.object({
  duration: z.string().optional(),
  staticDuration: z.string().optional(),
  distanceMeters: z.number().optional(),
  description: z.string().optional(),
  warnings: z.array(z.string()).optional(),
  legs: z.array(z.object({ steps: z.array(Step).optional() })).optional(),
});
type Route = z.infer<typeof Route>;

/** An empty answer, no route at all, is `{}`. */
const RoutesResponse = z.object({ routes: z.array(Route).optional() });

/** Google's `"1234s"` as seconds; 0 when it gave none. */
const seconds = (d: string | undefined) => Number(d?.match(/^(\d+(?:\.\d+)?)s$/)?.[1] ?? 0);

const tenths = (n: number) => Math.round(n * 10) / 10;

/** The fields asked for, and so billed: transit steps only for a transit route. */
const fieldMask = (mode: Mode) =>
  [
    "routes.duration",
    "routes.staticDuration",
    "routes.distanceMeters",
    "routes.description",
    "routes.warnings",
    ...(mode === "transit"
      ? ["routes.legs.steps.staticDuration", "routes.legs.steps.transitDetails"]
      : []),
  ].join(",");

const waypoint = (at: Coords) => ({
  location: { latLng: { latitude: at.latitude, longitude: at.longitude } },
});

/** "home", "my house", "my place": the saved home, never a search for the word. */
const isHome = (said: string) => /^(?:my\s+)?(?:home|house|place)$/i.test(said.trim());

/**
 * Their WORD for a place ("the office", "work", "my meeting"), not where it is. Searched for,
 * "the office" is whichever office Google likes: production and a live eval (2026-12-03)
 * routed to a coworking space across town while memory held their real office's address.
 */
const OWN_WORD =
  /^(?:the\s+|my\s+|our\s+)?(?:office|work|job|workplace|gym|school|meeting|appointment|event|flight|class|dentist|doctor)$/i;

function ownWord(said: string | undefined): ToolFailure | undefined {
  if (!(said && OWN_WORD.test(said.trim()))) return undefined;
  return toolFailure(
    `"${said.trim()}" is their word for a place, not where it is. Use the address your memory ` +
      "gives for it; for an event, find where it is on their calendar with app_task first; " +
      "otherwise ask them where it is.",
  );
}

async function theirZone(ctx: ToolContext): Promise<string | undefined> {
  const me = sessionOwner(ctx);
  if (isToolFailure(me)) return undefined;
  return (await readProfile(me).catch(() => undefined))?.timezone;
}

/** Where the trip starts: what they named, else where they are now, else home. */
function origin(said: string | undefined, ctx: ToolContext) {
  if (said && isHome(said)) return home(ctx);
  return locate(said, ctx);
}

type Destination = Coords & { to: string; address?: string };

/** Where it ends: home, or the place they named, looked up near where the trip starts. */
async function destination(
  said: string,
  start: Coords,
  ctx: ToolContext,
): Promise<Destination | ToolFailure> {
  if (isHome(said)) {
    const at = await home(ctx);
    return isToolFailure(at) ? at : { ...at, to: "home" };
  }
  const found = await geocode(said, ctx, start);
  if (isToolFailure(found)) return found;
  return {
    latitude: found.latitude,
    longitude: found.longitude,
    to: found.name,
    // The address only when the name isn't already it.
    address: found.name === found.formattedAddress ? undefined : found.formattedAddress,
  };
}

async function computeRoute(
  ctx: ToolContext,
  from: Coords,
  to: Coords,
  mode: Mode,
  when: { departAt?: number | undefined; arriveBy?: number | undefined } = {},
): Promise<Route | ToolFailure> {
  // Only a drive (traffic) and transit (timetables) depend on when; Google refuses a
  // departure time in the past, which nextClockTime never gives.
  const timed = mode === "drive" || mode === "transit";
  const iso = (t: number | undefined) =>
    timed && t !== undefined ? new Date(t).toISOString() : undefined;
  const res = await askGoogle("Route lookup", () =>
    routesApi(
      ctx,
      "POST",
      "/directions/v2:computeRoutes",
      known({
        origin: waypoint(from),
        destination: waypoint(to),
        travelMode: MODES[mode],
        // Traffic for "now" and for a time they named; TRAFFIC_AWARE_OPTIMAL bills higher.
        routingPreference: mode === "drive" ? "TRAFFIC_AWARE" : undefined,
        departureTime: iso(when.departAt),
        // Arrival times are transit-only in the Routes API.
        arrivalTime: mode === "transit" ? iso(when.arriveBy) : undefined,
      }),
      { headers: { "x-goog-fieldmask": fieldMask(mode) } },
    ),
  );
  if (isToolFailure(res)) return res;
  const route = RoutesResponse.parse(res).routes?.[0];
  if (!route) return toolFailure(`Google has no ${mode === "bike" ? "bike" : mode} route there.`);
  return route;
}

const stepsOf = (route: Route) => route.legs?.flatMap((l) => l.steps ?? []) ?? [];

/**
 * When a transit trip actually starts and ends: its first ride's departure less the walk
 * to the stop, and its last ride's arrival plus the walk from it. Undefined for a route
 * with no ride (Google sends a walk when that's faster).
 */
function transitSpan(steps: Step[]): { start: number; end: number } | undefined {
  const rides = steps.flatMap((s, i) => (s.transitDetails ? [i] : []));
  const first = rides[0];
  const last = rides.at(-1);
  if (first === undefined || last === undefined) return undefined;
  const walk = (part: Step[]) => part.reduce((sum, s) => sum + seconds(s.staticDuration), 0);
  const departs = Date.parse(steps[first]?.transitDetails?.stopDetails?.departureTime ?? "");
  const arrives = Date.parse(steps[last]?.transitDetails?.stopDetails?.arrivalTime ?? "");
  if (!(Number.isFinite(departs) && Number.isFinite(arrives))) return undefined;
  return {
    start: departs - walk(steps.slice(0, first)) * 1000,
    end: arrives + walk(steps.slice(last + 1)) * 1000,
  };
}

/** Each ride as it's said: "the 38 bus toward Ocean Beach, from Geary and Fillmore, at 5:12 PM". */
function rides(steps: Step[], now: number, tz: string | undefined) {
  return steps
    .flatMap((s) => (s.transitDetails ? [s.transitDetails] : []))
    .slice(0, MAX_RIDES)
    .map((t) => {
      const line = t.transitLine;
      const vehicle = line?.vehicle?.name?.text?.toLowerCase();
      const departs = Date.parse(t.stopDetails?.departureTime ?? "");
      return known({
        line: [line?.nameShort ?? line?.name, vehicle].filter(Boolean).join(" ") || undefined,
        toward: t.headsign,
        from: t.stopDetails?.departureStop?.name,
        departs: Number.isFinite(departs) ? spokenWhen(now, departs, tz) : undefined,
      });
    })
    .filter((r) => Object.keys(r).length);
}

export default tool({
  description:
    "How long it takes to get somewhere, by car (with traffic), walking, bike or transit, " +
    "and when to leave or when they'd arrive. Use it for 'how long to get to…', 'when " +
    "should I leave to be there by…', 'if I leave at… when do I get there', a trip from " +
    "somewhere other than where they are, or any mode but driving. Leave origin out to " +
    "start from where they are.",
  inputSchema: z.object({
    destination: z
      .string()
      .min(1)
      .describe(
        "Where they're going: a place name with its area when known ('Tartine Bakery, " +
          "Guerrero St'), an address, or 'home'. Copy it from a google_places result when " +
          "there was one. For their own places ('the office', 'the gym'), the address your " +
          "memory gives, never the word.",
      ),
    origin: z
      .string()
      .optional()
      .describe(
        "Where the trip starts, only when it isn't where they are now: 'home', an " +
          "address, or a place.",
      ),
    mode: z
      .enum(["drive", "walk", "bike", "transit"])
      .optional()
      .describe("How they're getting there; drive when they didn't say"),
    leave_at: clockTime(
      "the time they'd leave, only when they SAID one (five pm is 17:00); leave it out for " +
        "leaving now, and always when arrive_by is set",
    ).optional(),
    arrive_by: clockTime(
      "the time they need to be there, when they said one (seven pm is 19:00)",
    ).optional(),
  }),
  async execute(args, ctx) {
    // Before anything is read: their word for a place is refused, never looked up.
    const word = ownWord(args.destination) ?? ownWord(args.origin);
    if (word) return word;
    if (args.leave_at && args.arrive_by)
      return toolFailure("Give a time to leave or a time to arrive, not both.");
    const mode = args.mode ?? "drive";
    const now = Date.now();
    const tz = await theirZone(ctx);
    // "At seven" is the next seven where THEY are: tonight, or tomorrow once it's passed.
    const departAt = args.leave_at ? nextClockTime(now, args.leave_at, tz) : undefined;
    const arriveBy = args.arrive_by ? nextClockTime(now, args.arrive_by, tz) : undefined;

    const from: Located | ToolFailure = await origin(args.origin, ctx);
    if (isToolFailure(from)) return from;
    const to = await destination(args.destination, from, ctx);
    if (isToolFailure(to)) return to;

    let route = await computeRoute(ctx, from, to, mode, { departAt, arriveBy });
    if (isToolFailure(route)) return route;
    // To arrive by a time in a car, traffic then is what counts: ask again for the
    // departure the first answer implies, unless that is about now anyway.
    if (mode === "drive" && arriveBy !== undefined) {
      const guess = arriveBy - seconds(route.duration) * 1000;
      if (guess - now > NOW_MS) {
        const then = await computeRoute(ctx, from, to, mode, { departAt: guess });
        if (isToolFailure(then)) return then;
        route = then;
      }
    }
    // Transit plans BACKWARD from an arrival time: for a deadline too soon, Google's trip
    // would have had to start already, and clamping it to now made a 1-minute trip that
    // was never late. Ask for the next trip leaving now instead; it comes back `late`.
    if (mode === "transit" && arriveBy !== undefined) {
      const planned = transitSpan(stepsOf(route));
      if (planned && planned.start < now) {
        const next = await computeRoute(ctx, from, to, mode);
        if (isToolFailure(next)) return next;
        route = next;
      }
    }

    const steps = stepsOf(route);
    const took = seconds(route.duration) * 1000;
    const span = mode === "transit" ? transitSpan(steps) : undefined;
    const planned = span?.start ?? departAt ?? (arriveBy === undefined ? now : arriveBy - took);
    // A deadline already out of reach: leave now, and say when that gets them there.
    const start = Math.max(planned, now);
    const end = span ? span.end : start + took;
    const late = arriveBy !== undefined && end > arriveBy + 60_000;
    const traffic = seconds(route.duration) - seconds(route.staticDuration);
    const meters = route.distanceMeters;

    return known({
      from: from.place,
      to: to.to,
      toAddress: to.address,
      mode,
      minutes: Math.max(1, Math.round((end - start) / 60_000)),
      distanceMiles: meters === undefined ? undefined : tenths(meters / METERS_PER_MILE),
      distanceKm: meters === undefined ? undefined : tenths(meters / 1000),
      trafficMinutes:
        mode === "drive" && traffic >= TRAFFIC_WORTH_SAYING_S
          ? Math.round(traffic / 60)
          : undefined,
      via: route.description,
      leave: start - now > NOW_MS ? spokenWhen(now, start, tz) : "now",
      arrive: spokenWhen(now, end, tz),
      late: late || undefined,
      rides: mode === "transit" ? rides(steps, now, tz) : undefined,
      warnings: route.warnings,
    });
  },
});
