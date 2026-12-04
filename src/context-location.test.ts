import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { beforeEach, expect, test, vi } from "vitest";
import { sessionContext } from "./context.ts";
import {
  clearPlaceCache,
  coordsOf,
  describePlace,
  placeNear,
  spokenDistance,
} from "./search/google.ts";

// The socket's ?location= (the browser's live fix) and the saved home address both want
// the session's location slot, and sessionContext's answer REPLACES the socket's. So it
// must answer the home address only when the page reported no live location.
vi.mock("@alexkroman1/aai", async (original) => ({
  ...(await original<typeof import("@alexkroman1/aai")>()),
  sessionClientLocation: (ctx: { sessionId: string }) =>
    ctx.sessionId === "live-1" ? "45.5152,-122.6784" : undefined,
}));

const env = {
  SUPABASE_URL: "http://supabase.test",
  SUPABASE_SECRET_KEY: "sb_secret_test",
  GOOGLE_PLACES_API_KEY: "test-key",
};
beforeEach(clearPlaceCache);
const signal = new AbortController().signal;
const home = [{ key: "home_address", value: "742 Evergreen Terrace, Springfield" }];

/** Places Nearby: the closest place's address parts, and the best-known landmark. */
const nearby = (req: { json: unknown }) =>
  JSON.stringify(req.json).includes("POPULARITY")
    ? {
        body: {
          places: [
            {
              displayName: { text: "Moda Center" },
              location: { latitude: 45.5316, longitude: -122.6668 },
            },
          ],
        },
      }
    : {
        body: {
          places: [
            {
              addressComponents: [
                { shortText: "Downtown", types: ["neighborhood", "political"] },
                { shortText: "Portland", types: ["locality", "political"] },
                { shortText: "OR", types: ["administrative_area_level_1", "political"] },
              ],
            },
          ],
        },
      };

function backend(places: unknown = nearby) {
  installStubFetchRoutes({
    "GET supabase.test": (req) => ({ body: req.pathname.endsWith("/profile") ? home : [] }),
    "POST supabase.test": { status: 201 },
    "POST places.googleapis.com": places as never,
  });
}

test("with a live location, the session keeps it and is told the place, never the numbers", async () => {
  backend();
  const ctx = await sessionContext({ sessionId: "live-1", clientId: "u_1", env, signal });
  expect(ctx.location).toBeUndefined();
  expect(ctx.instructions).toMatch(
    /right now in Downtown, Portland, OR, about \d+ miles? from Moda Center/,
  );
  expect(ctx.instructions).not.toMatch(/45\.5152|122\.6784/);
  expect(ctx.instructions).toMatch(/Never say coordinates/);
});

test("when the place can't be looked up, still no numbers, and it says it can't tell", async () => {
  backend({ status: 403, body: { error: { message: "denied" } } });
  const ctx = await sessionContext({ sessionId: "live-1", clientId: "u_1", env, signal });
  expect(ctx.instructions).not.toMatch(/45\.5152|122\.6784/);
  expect(ctx.instructions).toMatch(/couldn't be looked up/);
});

test("a place reads as a person says it", () => {
  expect(spokenDistance(100)).toBe("right by");
  expect(spokenDistance(500)).toBe("a few blocks from");
  expect(spokenDistance(1000)).toBe("about half a mile from");
  expect(spokenDistance(1600)).toBe("about a mile from");
  expect(spokenDistance(5000)).toBe("about 3 miles from");
  expect(
    describePlace(["Chicago Loop", "Chicago", "IL"], { name: "Willis Tower", meters: 80 }),
  ).toBe("in Chicago Loop, Chicago, IL, right by Willis Tower");
  expect(describePlace([])).toBeUndefined();
});

test("without one, the saved home address is the session's location", async () => {
  backend();
  const ctx = await sessionContext({ sessionId: "s-2", clientId: "u_1", env, signal });
  expect(ctx.location).toBe("742 Evergreen Terrace, Springfield");
  expect(ctx.instructions).not.toMatch(/right now at/);
});

test("a spot is looked up once, an empty answer is no place, and the cache stays bounded", async () => {
  const net = installStubFetchRoutes({ "POST places.googleapis.com": nearby as never });
  const at = { latitude: 45.5152, longitude: -122.6784 };
  const first = await placeNear({ env }, at);
  expect(await placeNear({ env }, { latitude: 45.515_21, longitude: -122.678_41 })).toBe(first);
  expect(net.to("POST places.googleapis.com")).toHaveLength(2);

  clearPlaceCache();
  installStubFetchRoutes({ "POST places.googleapis.com": { body: {} } });
  expect(await placeNear({ env }, at)).toBeUndefined();

  // Past its size the cache starts over rather than growing without end.
  installStubFetchRoutes({ "POST places.googleapis.com": { body: { places: [{}] } } });
  for (let i = 0; i <= 500; i++) await placeNear({ env }, { latitude: i / 100, longitude: 0 });
  expect(coordsOf("45.5,-122.6")).toEqual({ latitude: 45.5, longitude: -122.6 });
  expect(coordsOf("Portland")).toBeUndefined();
});
