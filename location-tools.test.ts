import type { FetchRouteHandler } from "@alexkroman1/aai/testing";
import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { describe, expect, test } from "vitest";
import { installFakeSupabase, SUPABASE_ENV } from "./test-supabase.ts";
import airQuality from "./tools/air_quality.ts";
import pollen from "./tools/pollen.ts";
import updateProfile from "./tools/update_profile.ts";

// Where pollen and air_quality look (google.ts's `locate`): coordinates as given, a named
// place geocoded, else the page's live fix, else the saved home, which costs no lookup
// when its coordinates were saved with it and is never read back as a street address.
// Google's refusals come back as failures the model can say, not as thrown errors. And
// update_profile saves a home address only as Places formats it, with its coordinates.

const env = { ...SUPABASE_ENV, GOOGLE_PLACES_API_KEY: "g-test" };
const HOME = "742 Evergreen Terrace, Springfield, OR 97477, USA";

type Answer = { status?: number; body?: unknown };
type Google = { places?: Answer; pollen?: Answer; air?: Answer };

/** Google's three APIs, each answering `answers`' reply (or a plain match/forecast). */
function google(answers: Google = {}): FetchRouteHandler {
  return (req) => {
    if (req.host === "places.googleapis.com")
      return (
        answers.places ?? {
          body: {
            places: [{ location: { latitude: 44.05, longitude: -123.02 }, formattedAddress: HOME }],
          },
        }
      );
    if (req.host === "pollen.googleapis.com")
      return answers.pollen ?? { body: { dailyInfo: [{}] } };
    if (req.host === "airquality.googleapis.com")
      return answers.air ?? { body: { indexes: [{ code: "uaqi", aqi: 70 }] } };
  };
}

const profileRows = (clientId: string, fields: Record<string, string>) =>
  Object.entries(fields).map(([key, value]) => ({ client_id: clientId, key, value }));

function backend(answers: Google = {}, profile: Record<string, string> = {}) {
  return installFakeSupabase({ profile: profileRows("u_sam", profile) }, [google(answers)]);
}

const asSam = (extra: { clientLocation?: string } = {}) =>
  createToolContext({ env, clientId: "u_sam", ...extra });

/** Where a Google environment API was asked about, as "lat,lng". */
function askedAt(fake: ReturnType<typeof backend>): string[] {
  return fake.net.hits.flatMap((h) => {
    if (h.host === "pollen.googleapis.com")
      return [
        `${h.searchParams.get("location.latitude")},${h.searchParams.get("location.longitude")}`,
      ];
    if (h.host === "airquality.googleapis.com") {
      const body = JSON.stringify(h.json);
      const m = body.match(/"latitude":(-?[\d.]+),"longitude":(-?[\d.]+)/);
      return m ? [`${m[1]},${m[2]}`] : [];
    }
    return [];
  });
}

const geocodes = (fake: ReturnType<typeof backend>) => fake.net.to("places.googleapis.com");

describe("which place a lookup is for", () => {
  test("coordinates the model reads back are used as given, with no geocode", async () => {
    const fake = backend({}, { home_address: HOME, home_coords: "1,2" });
    const out = await runTool(pollen, { location: "41.8789, -87.6359" }, asSam());
    expect(out).toMatchObject({ place: "those coordinates" });
    expect(askedAt(fake)).toEqual(["41.8789,-87.6359"]);
    expect(geocodes(fake)).toEqual([]);
  });

  test("a named place is geocoded and answered as Google formats it", async () => {
    const fake = backend(
      {
        places: {
          body: {
            places: [
              {
                location: { latitude: 30.27, longitude: -97.74 },
                formattedAddress: "Austin, TX, USA",
              },
            ],
          },
        },
      },
      { home_address: HOME, home_coords: "1,2" },
    );
    const out = await runTool(
      airQuality,
      { location: "Austin" },
      asSam({ clientLocation: "45.5,-122.6" }),
    );
    expect(out).toMatchObject({ place: "Austin, TX, USA" });
    expect(askedAt(fake)).toEqual(["30.27,-97.74"]);
    const [search] = geocodes(fake);
    expect(search?.json).toEqual({ textQuery: "Austin", pageSize: 1 });
    expect(search?.headers["x-goog-api-key"]).toBe("g-test");
  });

  test("a match with no formatted address is named as they said it", async () => {
    backend({ places: { body: { places: [{ location: { latitude: 1, longitude: 2 } }] } } });
    const out = await runTool(pollen, { location: "Bend" }, asSam());
    expect(out).toMatchObject({ place: "Bend" });
  });

  test("with no place named, the page's live fix wins over home", async () => {
    const fake = backend({}, { home_address: HOME, home_coords: "1,2" });
    const out = await runTool(pollen, {}, asSam({ clientLocation: "45.5152,-122.6784" }));
    expect(out).toMatchObject({ place: "where you are" });
    expect(askedAt(fake)).toEqual(["45.5152,-122.6784"]);
  });

  test("otherwise home, from its saved coordinates, never naming the street", async () => {
    const fake = backend({}, { home_address: HOME, home_coords: "44.05,-123.02" });
    const out = await runTool(airQuality, {}, asSam());
    expect(out).toMatchObject({ place: "home" });
    expect(JSON.stringify(out)).not.toContain("Evergreen");
    expect(askedAt(fake)).toEqual(["44.05,-123.02"]);
    expect(geocodes(fake)).toEqual([]);
  });

  test("a home saved without coordinates is geocoded, still answered as home", async () => {
    const fake = backend({}, { home_address: HOME });
    const out = await runTool(pollen, {}, asSam());
    expect(out).toMatchObject({ place: "home" });
    expect(geocodes(fake)[0]?.json).toMatchObject({ textQuery: HOME });
  });

  test("a home that no longer geocodes is a failure, not a lookup", async () => {
    const fake = backend({ places: { body: {} } }, { home_address: HOME, home_coords: "garbage" });
    const out = await runTool(pollen, {}, asSam());
    expect(out).toMatchObject({ error: expect.stringContaining("Could not find a place") });
    expect(askedAt(fake)).toEqual([]);
  });

  test("only the signed-in user's home is read", async () => {
    const fake = installFakeSupabase(
      { profile: profileRows("u_other", { home_address: HOME, home_coords: "1,2" }) },
      [google()],
    );
    const out = await runTool(pollen, {}, asSam());
    expect(out).toMatchObject({ error: expect.stringMatching(/home address.*update_profile/) });
    expect(fake.requests()).toEqual(["GET /profile?client_id=eq.u_sam&select=key,value"]);
  });

  test("with no user and no place, there is nowhere to look", async () => {
    const fake = backend();
    const out = await runTool(pollen, {}, createToolContext({ env }));
    expect(out).toMatchObject({ error: expect.stringMatching(/signed in/) });
    expect(fake.net.hits).toEqual([]);
  });
});

describe("Google refusing", () => {
  test("a refused geocode is Google's first sentence, as a tool error", async () => {
    const fake = backend({
      places: {
        status: 403,
        body: { error: { message: "API key not valid. Please pass a valid key." } },
      },
    });
    const out = await runTool(pollen, { location: "Austin" }, asSam());
    expect(out).toEqual({ error: "Could not look up the place: API key not valid" });
    expect(askedAt(fake)).toEqual([]);
  });

  test("a refusal with no message names the status", async () => {
    backend({ places: { status: 404, body: "nope" } });
    const out = await runTool(airQuality, { location: "Austin" }, asSam());
    expect(out).toEqual({ error: "Could not look up the place: HTTP 404" });
  });

  test("a place Google can't find is said so", async () => {
    backend({ places: { body: { places: [] } } });
    const out = await runTool(pollen, { location: "Nowhereville" }, asSam());
    expect(out).toEqual({ error: 'Could not find a place called "Nowhereville".' });
  });

  test("a refused pollen or air lookup is a tool error naming which", async () => {
    const refusal = {
      status: 403,
      body: { error: { message: "Pollen API has not been used. Enable it." } },
    };
    backend({ pollen: refusal, air: { status: 429, body: {} } });
    expect(await runTool(pollen, { location: "1,2" }, asSam())).toEqual({
      error: "Pollen lookup failed: Pollen API has not been used",
    });
    expect(await runTool(airQuality, { location: "1,2" }, asSam())).toEqual({
      error: "Air quality lookup failed: HTTP 429",
    });
  });

  test("a missing Google key throws as a setup error, not dressed up as Google's answer", async () => {
    const fake = installFakeSupabase({}, [google()]);
    const keyless = createToolContext({ env: SUPABASE_ENV, clientId: "u_sam" });
    await expect(runTool(pollen, { location: "1,2" }, keyless)).rejects.toThrow(
      /GOOGLE_PLACES_API_KEY/,
    );
    await expect(runTool(airQuality, { location: "Austin" }, keyless)).rejects.toThrow(
      /GOOGLE_PLACES_API_KEY/,
    );
    expect(fake.net.hits).toEqual([]);
  });
});

describe("pollen", () => {
  test("reads each pollen type's level and the three worst plants, worst first", async () => {
    const fake = backend({
      pollen: {
        body: {
          dailyInfo: [
            {
              pollenTypeInfo: [
                {
                  displayName: "Grass",
                  indexInfo: { value: 3, category: "Moderate" },
                  healthRecommendations: ["Keep windows shut."],
                },
                { displayName: "Tree", inSeason: false },
                { displayName: "Weed", inSeason: true },
              ],
              plantInfo: [
                { displayName: "Oak", indexInfo: { value: 2, category: "Low" } },
                { displayName: "Birch", indexInfo: { value: 0, category: "None" } },
                { displayName: "Ragweed" },
                { displayName: "Grasses", indexInfo: { value: 4, category: "High" } },
                { displayName: "Alder", indexInfo: { value: 1, category: "Very low" } },
                { displayName: "Elm", indexInfo: { value: 1, category: "Very low" } },
              ],
            },
          ],
        },
      },
    });
    const out = await runTool(pollen, { location: "1,2" }, asSam());
    expect(out).toEqual({
      place: "those coordinates",
      types: [
        { type: "Grass", level: "Moderate" },
        { type: "Tree", level: "out of season" },
        { type: "Weed", level: "none" },
      ],
      worstPlants: ["Grasses (High)", "Oak (Low)", "Alder (Very low)"],
      tip: "Keep windows shut.",
    });
    const [asked] = fake.net.to("pollen.googleapis.com");
    expect(asked?.searchParams.get("days")).toBe("1");
  });

  test("a day with nothing reported is empty, not an error", async () => {
    backend();
    const out = await runTool(pollen, { location: "1,2" }, asSam());
    expect(out).toEqual({ place: "those coordinates", types: [], worstPlants: [], tip: undefined });
  });

  test("no forecast at all is said so", async () => {
    backend({ pollen: { body: {} } });
    const out = await runTool(pollen, { location: "1,2" }, asSam());
    expect(out).toEqual({ error: "No pollen forecast for that place." });
  });
});

describe("air quality", () => {
  test("prefers the local US index, and names its pollutant in words", async () => {
    const fake = backend({
      air: {
        body: {
          indexes: [
            { code: "uaqi", aqi: 60, category: "Good", dominantPollutant: "o3" },
            { code: "usa_epa", aqi: 42, category: "Good air quality", dominantPollutant: "pm25" },
          ],
          healthRecommendations: { generalPopulation: "Enjoy the outdoors." },
        },
      },
    });
    const out = await runTool(airQuality, { location: "1,2" }, asSam());
    expect(out).toEqual({
      place: "those coordinates",
      aqi: 42,
      scale: "US AQI",
      category: "Good air quality",
      mainPollutant: "fine particles",
      tip: "Enjoy the outdoors.",
    });
    expect(fake.net.to("airquality.googleapis.com")[0]?.json).toMatchObject({
      extraComputations: ["LOCAL_AQI", "HEALTH_RECOMMENDATIONS"],
    });
  });

  test("falls back to the universal index, and an unknown pollutant as its code", async () => {
    backend({ air: { body: { indexes: [{ code: "uaqi", aqi: 70, dominantPollutant: "nh3" }] } } });
    const out = await runTool(airQuality, { location: "1,2" }, asSam());
    expect(out).toMatchObject({ aqi: 70, scale: "uaqi", mainPollutant: "nh3" });
  });

  test("another region's local scale is named by its code", async () => {
    backend({ air: { body: { indexes: [{ code: "uaqi" }, { code: "gbr_defra", aqi: 3 }] } } });
    const out = await runTool(airQuality, { location: "1,2" }, asSam());
    expect(out).toMatchObject({ aqi: 3, scale: "gbr_defra", mainPollutant: undefined });
  });

  test("no index at all is said so", async () => {
    backend({ air: { body: {} } });
    const out = await runTool(airQuality, { location: "1,2" }, asSam());
    expect(out).toEqual({ error: "No air quality data for that place." });
  });
});

describe("update_profile, name and home", () => {
  const rowsOf = (fake: ReturnType<typeof backend>) => fake.tables.profile ?? [];

  test("a home address is saved as Places formats it, with its coordinates", async () => {
    const fake = backend();
    const out = await runTool(
      updateProfile,
      { field: "home_address", value: " 742 evergreen " },
      asSam(),
    );
    expect(out).toEqual({ saved: "home_address", address: HOME });
    expect(geocodes(fake)[0]?.json).toMatchObject({ textQuery: "742 evergreen" });
    expect(rowsOf(fake)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ client_id: "u_sam", key: "home_address", value: HOME }),
        expect.objectContaining({ client_id: "u_sam", key: "home_coords", value: "44.05,-123.02" }),
      ]),
    );
  });

  test("an address Places can't find is not saved", async () => {
    const fake = backend({ places: { body: { places: [] } } }, { home_address: "old" });
    const out = await runTool(updateProfile, { field: "home_address", value: "zzz" }, asSam());
    expect(out).toMatchObject({ error: expect.stringContaining("zzz") });
    expect(rowsOf(fake)).toEqual([expect.objectContaining({ key: "home_address", value: "old" })]);
  });

  test("a name is saved as said, trimmed", async () => {
    const fake = backend();
    const out = await runTool(updateProfile, { field: "name", value: " Sam " }, asSam());
    expect(out).toEqual({ saved: "name", name: "Sam" });
    expect(rowsOf(fake)).toEqual([
      expect.objectContaining({ client_id: "u_sam", key: "name", value: "Sam" }),
    ]);
  });

  test("clearing home forgets its coordinates too, and only this user's", async () => {
    const fake = installFakeSupabase({
      profile: [
        ...profileRows("u_sam", { home_address: HOME, home_coords: "1,2", name: "Sam" }),
        ...profileRows("u_other", { home_address: HOME, home_coords: "1,2" }),
      ],
    });
    const out = await runTool(updateProfile, { field: "home_address", value: null }, asSam());
    expect(out).toEqual({ cleared: "home_address" });
    expect(fake.tables.profile?.map((r) => `${r.client_id}:${r.key}`)).toEqual([
      "u_sam:name",
      "u_other:home_address",
      "u_other:home_coords",
    ]);
  });

  test("a blank value clears just that field", async () => {
    const fake = backend({}, { name: "Sam", phone: "+15035550100" });
    const out = await runTool(updateProfile, { field: "name", value: "  " }, asSam());
    expect(out).toEqual({ cleared: "name" });
    expect(rowsOf(fake).map((r) => r.key)).toEqual(["phone"]);
  });

  test("refuses a session with no user, and writes nothing", async () => {
    const fake = backend();
    const out = await runTool(
      updateProfile,
      { field: "name", value: "Sam" },
      createToolContext({ env }),
    );
    expect(out).toMatchObject({ error: expect.any(String) });
    expect(fake.net.hits).toEqual([]);
  });
});
