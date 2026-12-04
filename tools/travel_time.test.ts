import type { FetchRouteHandler, FetchRouteRequest } from "@alexkroman1/aai/testing";
import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { installFakeSupabase, profileRows, SUPABASE_ENV } from "#test/helpers/supabase.ts";
import travelTime from "./travel_time.ts";

// The Places skill's travel times (tools/travel_time.ts, Google's Routes API): the trip
// starts where they are, else home, and ends at the place they named looked up near that
// start. The model passes the clock time they said; the tool returns when to leave and when
// they'd arrive in their own zone, and says plainly when a deadline can't be made.

const env = { ...SUPABASE_ENV, GOOGLE_PLACES_API_KEY: "g-test" };
const TZ = "America/Los_Angeles";
/** Noon in San Francisco. */
const NOW = Date.parse("2026-12-03T20:00:00Z");
const HERE = "37.76,-122.42";

const TARTINE = {
  location: { latitude: 37.761, longitude: -122.424 },
  formattedAddress: "600 Guerrero St, San Francisco, CA 94110, USA",
  displayName: { text: "Tartine Bakery" },
};

type Answer = { status?: number; body?: unknown };
type Body = { departureTime?: string; arrivalTime?: string; travelMode?: string };

/** Places answers `place`; Routes answers whatever `routes` makes of the request. */
function google(route: (body: Body) => Answer, place: Answer = { body: { places: [TARTINE] } }) {
  const handler: FetchRouteHandler = (req: FetchRouteRequest) => {
    if (req.host === "places.googleapis.com") return place;
    if (req.host === "routes.googleapis.com") return route(req.json as Body);
  };
  return handler;
}

const drive = (seconds: number, extra: Record<string, unknown> = {}) => ({
  body: { routes: [{ duration: `${seconds}s`, ...extra }] },
});

function backend(
  route: (body: Body) => Answer,
  place?: Answer,
  profile: Record<string, string> = { timezone: TZ },
) {
  return installFakeSupabase({ profile: profileRows("u_sam", profile) }, [google(route, place)]);
}

const asSam = (clientLocation: string | undefined = HERE) =>
  createToolContext({ env, clientId: "u_sam", ...(clientLocation ? { clientLocation } : {}) });

const routeCalls = (fake: ReturnType<typeof backend>) => fake.net.to("routes.googleapis.com");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("travel_time", () => {
  test("a drive from where they are, with traffic, to the place found near them", async () => {
    const fake = backend(() =>
      drive(1200, { staticDuration: "840s", distanceMeters: 4828, description: "Mission St" }),
    );
    const out = await runTool(travelTime, { destination: "Tartine" }, asSam());
    expect(out).toEqual({
      from: "where you are",
      to: "Tartine Bakery",
      toAddress: "600 Guerrero St, San Francisco, CA 94110, USA",
      mode: "drive",
      minutes: 20,
      distanceMiles: 3,
      distanceKm: 4.8,
      trafficMinutes: 6,
      via: "Mission St",
      leave: "now",
      arrive: "in 20 minutes",
    });

    const search = fake.net.to("places.googleapis.com")[0]?.json;
    expect(search).toMatchObject({
      textQuery: "Tartine",
      locationBias: { circle: { center: { latitude: 37.76, longitude: -122.42 } } },
    });
    const [call] = routeCalls(fake);
    expect(call?.json).toEqual({
      origin: { location: { latLng: { latitude: 37.76, longitude: -122.42 } } },
      destination: { location: { latLng: { latitude: 37.761, longitude: -122.424 } } },
      travelMode: "DRIVE",
      routingPreference: "TRAFFIC_AWARE",
    });
    expect(call?.headers["x-goog-fieldmask"]).not.toContain("transitDetails");
  });

  test("to arrive by seven, traffic then decides when to leave", async () => {
    const fake = backend((b) => drive(b.departureTime ? 2400 : 1800));
    const out = await runTool(travelTime, { destination: "Tartine", arrive_by: "19:00" }, asSam());
    expect(out).toMatchObject({ leave: "6:20 PM", arrive: "7 PM", minutes: 40 });
    expect(out).not.toHaveProperty("late");
    expect(routeCalls(fake).map((c) => (c.json as Body).departureTime)).toEqual([
      undefined,
      "2026-12-04T02:30:00.000Z",
    ]);
  });

  test("a deadline out of reach comes back late, leaving now", async () => {
    const fake = backend(() => drive(1800));
    const out = await runTool(travelTime, { destination: "Tartine", arrive_by: "12:10" }, asSam());
    expect(out).toMatchObject({ late: true, leave: "now", arrive: "in 30 minutes" });
    expect(routeCalls(fake)).toHaveLength(1);
  });

  test("leaving at five asks for traffic at five", async () => {
    const fake = backend(() => drive(1500));
    const out = await runTool(travelTime, { destination: "Tartine", leave_at: "17:00" }, asSam());
    expect(out).toMatchObject({ leave: "5 PM", arrive: "5:25 PM" });
    const body = routeCalls(fake)[0]?.json as Body | undefined;
    expect(body?.departureTime).toBe("2026-12-04T01:00:00.000Z");
  });

  test("a walk from home: no traffic, no departure time, and one lookup for a deadline", async () => {
    const fake = backend(() => drive(900), undefined, {
      timezone: TZ,
      home_address: "1 Home St",
      home_coords: "37.7,-122.4",
    });
    const out = await runTool(
      travelTime,
      { destination: "Dolores Park", origin: "home", mode: "walk", arrive_by: "13:00" },
      asSam(),
    );
    expect(out).toMatchObject({
      from: "home",
      mode: "walk",
      leave: "in 45 minutes",
      arrive: "1 PM",
    });
    expect(routeCalls(fake).map((c) => c.json)).toEqual([
      {
        origin: { location: { latLng: { latitude: 37.7, longitude: -122.4 } } },
        destination: { location: { latLng: { latitude: 37.761, longitude: -122.424 } } },
        travelMode: "WALK",
      },
    ]);
  });

  test("transit: the walk to the first stop, each ride, and the walk at the end", async () => {
    /** One ride: departs and arrives at these UTC times, on `line`. */
    const ride = (dep: string, arr: string, details: Record<string, unknown>) => ({
      staticDuration: "1500s",
      transitDetails: {
        ...details,
        stopDetails: {
          departureTime: `2026-12-04T${dep}:00Z`,
          arrivalTime: `2026-12-04T${arr}:00Z`,
          ...(details.stopDetails as object),
        },
      },
    });
    const steps = [
      { staticDuration: "240s" }, // the walk to the stop
      ride("00:50", "01:15", {
        headsign: "Ocean Beach",
        transitLine: { nameShort: "38", vehicle: { name: { text: "Bus" } } },
        stopDetails: { departureStop: { name: "Geary & Fillmore" } },
      }),
      ride("01:18", "01:22", { transitLine: { name: "BART" } }),
      { staticDuration: "180s" }, // the walk from the last stop
      {},
    ];
    const fake = backend(() => ({
      body: { routes: [{ duration: "2700s", legs: [{ steps }] }] },
    }));
    const out = await runTool(
      travelTime,
      { destination: "Tartine", mode: "transit", arrive_by: "17:30" },
      asSam(),
    );
    expect(out).toMatchObject({
      mode: "transit",
      leave: "4:46 PM",
      arrive: "5:25 PM",
      minutes: 39,
      rides: [
        { line: "38 bus", toward: "Ocean Beach", from: "Geary & Fillmore", departs: "4:50 PM" },
        { line: "BART", departs: "5:18 PM" },
      ],
    });
    expect(out).not.toHaveProperty("late");
    const [call] = routeCalls(fake);
    expect(call?.json).toMatchObject({
      travelMode: "TRANSIT",
      arrivalTime: "2026-12-04T01:30:00.000Z",
    });
    expect(call?.headers["x-goog-fieldmask"]).toContain("routes.legs.steps.transitDetails");
  });

  test("transit to a deadline too soon: the next trip leaving now, late", async () => {
    // Noon now, "by 12:10". Planned backward from 12:10, Google's trip left at 11:50;
    // leaving now, the next one gets there at 12:35.
    const trip = (dep: string, arr: string) => ({
      body: {
        routes: [
          {
            duration: "1200s",
            legs: [
              {
                steps: [
                  {
                    transitDetails: {
                      transitLine: { name: "BART" },
                      stopDetails: {
                        departureTime: `2026-12-03T${dep}:00Z`,
                        arrivalTime: `2026-12-03T${arr}:00Z`,
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    const fake = backend((b) => (b.arrivalTime ? trip("19:50", "20:10") : trip("20:15", "20:35")));
    const out = await runTool(
      travelTime,
      { destination: "Tartine", mode: "transit", arrive_by: "12:10" },
      asSam(),
    );
    expect(out).toMatchObject({ late: true, leave: "in 15 minutes", arrive: "in 35 minutes" });
    expect(out).toMatchObject({ minutes: 20, rides: [{ line: "BART", departs: "in 15 minutes" }] });
    expect(routeCalls(fake).map((c) => (c.json as Body).arrivalTime)).toEqual([
      "2026-12-03T20:10:00.000Z",
      undefined,
    ]);
  });

  test("transit with no timed ride (or no ride) falls back to the route's duration", async () => {
    backend(() => ({
      body: {
        routes: [{ duration: "600s", legs: [{ steps: [{ transitDetails: {} }] }, {}] }],
      },
    }));
    const out = await runTool(
      travelTime,
      { destination: "Tartine", mode: "transit", arrive_by: "12:05" },
      asSam(),
    );
    expect(out).toMatchObject({ late: true, leave: "now", arrive: "in 10 minutes", minutes: 10 });
    expect(out).not.toHaveProperty("rides");

    backend(() => drive(600));
    expect(
      await runTool(travelTime, { destination: "Tartine", mode: "transit" }, asSam()),
    ).toMatchObject({ minutes: 10, leave: "now" });
  });

  test("going home, from a named start: home is never a search, and is said as 'home'", async () => {
    const fake = backend(
      () => drive(60),
      { body: { places: [{ ...TARTINE, displayName: undefined }] } },
      { timezone: TZ, home_address: "1 Home St", home_coords: "37.7,-122.4" },
    );
    const out = await runTool(
      travelTime,
      { destination: "my house", origin: "600 Guerrero St" },
      asSam(),
    );
    expect(out).toMatchObject({ from: TARTINE.formattedAddress, to: "home", minutes: 1 });
    expect(out).not.toHaveProperty("toAddress");
    expect(fake.net.to("places.googleapis.com")).toHaveLength(1);
  });

  test("a place named by its address says it once", async () => {
    backend(() => drive(60), { body: { places: [{ ...TARTINE, displayName: undefined }] } });
    const out = await runTool(travelTime, { destination: "600 Guerrero" }, asSam());
    expect(out).toMatchObject({ to: TARTINE.formattedAddress });
    expect(out).not.toHaveProperty("toAddress");
  });

  test("with no zone they can be read in, times are still worked out", async () => {
    installFakeSupabase({}, [
      google(() => drive(300)),
      (req) => (req.host === "supabase.test" ? { status: 500, body: {} } : undefined),
    ]);
    expect(await runTool(travelTime, { destination: "Tartine" }, asSam())).toMatchObject({
      minutes: 5,
    });
    backend(() => drive(300));
    const anonymous = createToolContext({ env, clientLocation: HERE });
    expect(await runTool(travelTime, { destination: "Tartine" }, anonymous)).toMatchObject({
      minutes: 5,
    });
  });
});

describe("what it can't do, said plainly", () => {
  test("both a leave and an arrival time", async () => {
    const fake = backend(() => drive(60));
    const out = await runTool(
      travelTime,
      { destination: "Tartine", leave_at: "17:00", arrive_by: "18:00" },
      asSam(),
    );
    expect(out).toMatchObject({ error: expect.stringContaining("not both") });
    expect(fake.net.hits).toEqual([]);
  });

  test("no start: no location and no home", async () => {
    backend(() => drive(60), undefined, {});
    const out = await runTool(travelTime, { destination: "Tartine" }, asSam(""));
    expect(out).toMatchObject({ error: expect.stringContaining("home") });
  });

  test("no home to go to", async () => {
    backend(() => drive(60), undefined, {});
    const out = await runTool(travelTime, { destination: "home" }, asSam());
    expect(out).toMatchObject({ error: expect.stringContaining("home") });
  });

  test("their word for a place is never searched for: memory's address, the calendar, or ask", async () => {
    const fake = backend(() => drive(60));
    for (const args of [
      { destination: "the office" },
      { destination: "my meeting" },
      { destination: "Tartine", origin: "work" },
    ]) {
      const out = await runTool(travelTime, args, asSam());
      expect(out).toMatchObject({ error: expect.stringContaining("their word for a place") });
    }
    expect(fake.net.hits).toEqual([]);
  });

  test("a place Google can't find", async () => {
    backend(() => drive(60), { body: {} });
    const out = await runTool(travelTime, { destination: "Nowhere Diner" }, asSam());
    expect(out).toMatchObject({ error: expect.stringContaining("Nowhere Diner") });
  });

  test("no route, and a refused one", async () => {
    backend(() => ({ body: {} }));
    expect(
      await runTool(travelTime, { destination: "Tartine", mode: "bike" }, asSam()),
    ).toMatchObject({ error: "Google has no bike route there." });
    expect(await runTool(travelTime, { destination: "Tartine" }, asSam())).toMatchObject({
      error: "Google has no drive route there.",
    });

    backend(() => ({ status: 403, body: { error: { message: "Routes API is off. Enable it." } } }));
    expect(await runTool(travelTime, { destination: "Tartine" }, asSam())).toMatchObject({
      error: "Route lookup failed: Routes API is off",
    });
  });

  test("the second lookup for a deadline failing", async () => {
    backend((b) => (b.departureTime ? { status: 500, body: {} } : drive(600)));
    const out = await runTool(travelTime, { destination: "Tartine", arrive_by: "19:00" }, asSam());
    expect(out).toMatchObject({ error: "Route lookup failed: HTTP 500" });
  });

  test("the next-trip lookup for a transit deadline too soon failing", async () => {
    // Planned backward from 12:10, the trip left at 11:50; asking for one leaving now fails.
    const gone = {
      transitDetails: {
        stopDetails: {
          departureTime: "2026-12-03T19:50:00Z",
          arrivalTime: "2026-12-03T20:10:00Z",
        },
      },
    };
    backend((b) =>
      b.arrivalTime
        ? { body: { routes: [{ duration: "1200s", legs: [{ steps: [gone] }] }] } }
        : { status: 500, body: {} },
    );
    const out = await runTool(
      travelTime,
      { destination: "Tartine", mode: "transit", arrive_by: "12:10" },
      asSam(),
    );
    expect(out).toMatchObject({ error: "Route lookup failed: HTTP 500" });
  });
});
