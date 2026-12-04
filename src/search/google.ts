import {
  isToolFailure,
  requireEnv,
  sessionClientLocation,
  type ToolContext,
  type ToolFailure,
  toolFailure,
} from "@alexkroman1/aai";
import type { EnvContext } from "@alexkroman1/aai/step";
import { HttpError, isRecord, jsonClient } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { missingField, readProfile, sessionOwner } from "#src/profile.ts";

// Shared by the Google tools (`tools/pollen.ts`, `tools/place_details.ts`, `tools/travel_time.ts`,
// `tools/air_quality.ts`) and `update_profile`. It lives beside agent.ts because
// `tools/` is flat and every file there must be a tool.
//
// Both APIs take coordinates, so a named place is geocoded first with Places text
// search on the `google_places` key. No place named means home: the profile's
// home_address, whose coordinates were saved with it, so that costs no lookup.

const LocateResponse = z.object({
  places: z
    .array(
      z.object({
        location: z.object({ latitude: z.number(), longitude: z.number() }),
        formattedAddress: z.string().optional(),
        displayName: z.object({ text: z.string() }).optional(),
      }),
    )
    .optional(),
});

export const locationField = z
  .string()
  .optional()
  .describe(
    "A city or place name, e.g. 'Austin, TX'. Omit for where they are now (their home " +
      "when the page shared no location).",
  );

/** "41.8789,-87.6359" (a browser's fix) as its two numbers; null for a place name. */
const coordinatePair = (text: string | undefined) =>
  text?.trim().match(/^(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)$/) ?? null;

export type Located = { latitude: number; longitude: number; place: string };

/** Google's own message in a refused body, first sentence only: the model reads it aloud. */
function googleSentence(body: unknown): string | undefined {
  return isRecord(body) && isRecord(body.error) && typeof body.error.message === "string"
    ? body.error.message.split(". ")[0]
    : undefined;
}

const googleKey = (env: Readonly<Partial<Record<string, string>>>) => ({
  "x-goog-api-key": requireEnv({ env }, "GOOGLE_PLACES_API_KEY"),
});

export const placesApi = jsonClient({
  label: "Google Places",
  baseUrl: "https://places.googleapis.com/v1",
  headers: googleKey,
  errorMessage: googleSentence,
});

// The environment APIs, on the same key. jsonClient, not the SDK's fetchJson: that one takes
// the builtins' screened fetch, which is for model-chosen URLs and which an eval's network
// cannot see, so an eval's lookups went to the real Google with a fake key.
export const pollenApi = jsonClient({
  label: "Google Pollen",
  baseUrl: "https://pollen.googleapis.com/v1",
  headers: googleKey,
  errorMessage: googleSentence,
});

// Routes API (computeRoutes), for travel times: tools/travel_time.ts. The project needs the
// Routes API enabled on the same key.
export const routesApi = jsonClient({
  label: "Google Routes",
  baseUrl: "https://routes.googleapis.com",
  headers: googleKey,
  errorMessage: googleSentence,
});

export const airQualityApi = jsonClient({
  label: "Google Air Quality",
  baseUrl: "https://airquality.googleapis.com/v1",
  headers: googleKey,
  errorMessage: googleSentence,
});

/** Drops undefined and empty-list fields, so the model reads only what Google knew. */
export const known = (o: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length)),
  );

/** A Google API call, with a refusal answered as a failure the model can read out. */
export async function askGoogle(
  what: string,
  call: () => Promise<unknown>,
): Promise<unknown | ToolFailure> {
  try {
    return await call();
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return toolFailure(`${what} failed: ${googleSentence(err.body) ?? `HTTP ${err.status}`}`);
  }
}

export type Geocoded = {
  latitude: number;
  longitude: number;
  formattedAddress: string;
  /** The place's own name ("Costco Wholesale"); for a bare address, the address. */
  name: string;
};

export type Coords = { latitude: number; longitude: number };

/** How far a bias reaches, in meters: "near" for a home speaker, as the builtin has it. */
export const BIAS_RADIUS_M = 15_000;

/** A Places `locationBias` around `near`: favors it, never limits to it. */
export const biasToward = (near: Coords) => ({
  circle: { center: { latitude: near.latitude, longitude: near.longitude }, radius: BIAS_RADIUS_M },
});

/**
 * The best match for `query`, or a failure the model can read out. With `near`, results
 * lean toward it ("the Costco" is the one nearby), but a place named elsewhere is still
 * found there. displayName costs nothing more: location already bills at its tier.
 */
export async function geocode(
  query: string,
  ctx: EnvContext,
  near?: Coords,
): Promise<Geocoded | ToolFailure> {
  let body: unknown;
  try {
    body = await placesApi(
      ctx,
      "POST",
      "/places:searchText",
      { textQuery: query, pageSize: 1, ...(near ? { locationBias: biasToward(near) } : {}) },
      {
        headers: {
          "x-goog-fieldmask": "places.location,places.formattedAddress,places.displayName",
        },
      },
    );
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    const why = googleSentence(err.body) ?? `HTTP ${err.status}`;
    return toolFailure(`Could not look up the place: ${why}`);
  }
  const found = LocateResponse.parse(body).places?.[0];
  if (!found) return toolFailure(`Could not find a place called "${query}".`);
  const formattedAddress = found.formattedAddress ?? query;
  return { ...found.location, formattedAddress, name: found.displayName?.text ?? formattedAddress };
}

export async function locate(
  location: string | undefined,
  ctx: ToolContext,
): Promise<Located | ToolFailure> {
  // Coordinates as given: the model may read back the ones the prompt says they are at,
  // and Places text search refuses a coordinate pair with a 400.
  const given = coordinatePair(location);
  if (given)
    return { latitude: Number(given[1]), longitude: Number(given[2]), place: "those coordinates" };
  if (location) {
    const found = await geocode(location, ctx);
    if (isToolFailure(found)) return found;
    return { latitude: found.latitude, longitude: found.longitude, place: found.formattedAddress };
  }

  // Where they are now, when the page shared it (context.ts), before the home address.
  const live = coordinatePair(sessionClientLocation(ctx));
  if (live)
    return { latitude: Number(live[1]), longitude: Number(live[2]), place: "where you are" };

  return home(ctx);
}

/** Their saved home, never read back as a street address: "from home", "near home". */
export async function home(ctx: ToolContext): Promise<Located | ToolFailure> {
  const me = sessionOwner(ctx);
  if (isToolFailure(me)) return me;
  const profile = await readProfile(me);
  if (!profile.home_address)
    return toolFailure(missingField("home_address", "for anything near home"));
  const [lat, lng] = (profile.home_coords ?? "").split(",").map(Number);
  if (lat !== undefined && lng !== undefined && Number.isFinite(lat) && Number.isFinite(lng)) {
    // Never read the home street address back.
    return { latitude: lat, longitude: lng, place: "home" };
  }
  const found = await geocode(profile.home_address, ctx);
  if (isToolFailure(found)) return found;
  return { latitude: found.latitude, longitude: found.longitude, place: "home" };
}

// Where a browser's fix IS, in words, for the session's opening (context.ts): the model
// was given "37.7245,-122.2012" and read the numbers aloud, then named the wrong city from
// them (production, 2026-12-03, at Oakland Airport). Like Muse's geocode.reverse, the
// lookup is code's job; the model only says the answer. Two Nearby searches on the Places
// key (the project has no Geocoding API): the closest place's address parts for the area,
// which is authoritative, and the best-known landmark within LANDMARK_RADIUS_M with how far
// it is, so "near the airport" never becomes "at Pier 39".

const LANDMARK_RADIUS_M = 2500;
const LANDMARK_TYPES = [
  "airport",
  "international_airport",
  "university",
  "stadium",
  "shopping_mall",
  "amusement_park",
  "train_station",
  "hospital",
  "tourist_attraction",
  "museum",
];
const AREA_TYPES = ["neighborhood", "sublocality", "locality", "administrative_area_level_1"];

const NearbyResponse = z.object({
  places: z
    .array(
      z.object({
        displayName: z.object({ text: z.string() }).optional(),
        location: z.object({ latitude: z.number(), longitude: z.number() }).optional(),
        addressComponents: z
          .array(z.object({ shortText: z.string().optional(), types: z.array(z.string()) }))
          .optional(),
      }),
    )
    .optional(),
});

/** Meters between two points (haversine): close enough for "about a mile". */
export function metersBetween(a: Coords, b: Coords): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(h));
}

/** A distance as a person says it. */
export function spokenDistance(meters: number): string {
  if (meters < 250) return "right by";
  const miles = meters / 1609.34;
  if (miles < 0.4) return "a few blocks from";
  if (miles < 0.75) return "about half a mile from";
  if (miles < 1.25) return "about a mile from";
  return `about ${Math.round(miles)} miles from`;
}

/** The area and landmark as one phrase: "in Chicago Loop, Chicago, IL, right by Willis Tower". */
export function describePlace(
  area: readonly string[],
  landmark?: { name: string; meters: number },
): string | undefined {
  const parts = [
    ...(area.length ? [`in ${area.join(", ")}`] : []),
    ...(landmark ? [`${spokenDistance(landmark.meters)} ${landmark.name}`] : []),
  ];
  return parts.length ? parts.join(", ") : undefined;
}

/** Fixes ~100 m apart share an answer: a session start pays for a lookup once per spot. */
const placeCache = new Map<string, string | undefined>();
const PLACE_CACHE_MAX = 500;

/**
 * Where `at` is, in words ("in Oakland, CA, about a mile from Oakland San Francisco Bay
 * Airport"), or undefined when Google can't say. Never throws: a failed lookup leaves
 * the opening without a place, never the session without an opening.
 */
export async function placeNear(
  ctx: EnvContext & { signal?: AbortSignal | undefined },
  at: Coords,
): Promise<string | undefined> {
  const key = `${at.latitude.toFixed(3)},${at.longitude.toFixed(3)}`;
  if (placeCache.has(key)) return placeCache.get(key);
  const center = { latitude: at.latitude, longitude: at.longitude };
  const nearby = (body: Record<string, unknown>, fields: string) =>
    placesApi(ctx, "POST", "/places:searchNearby", body, {
      headers: { "x-goog-fieldmask": fields },
    })
      .then((b) => NearbyResponse.parse(b).places ?? [])
      .catch(() => undefined);
  const [closest, famous] = await Promise.all([
    nearby(
      {
        maxResultCount: 1,
        rankPreference: "DISTANCE",
        locationRestriction: { circle: { center, radius: 500 } },
      },
      "places.addressComponents",
    ),
    nearby(
      {
        maxResultCount: 1,
        rankPreference: "POPULARITY",
        includedPrimaryTypes: LANDMARK_TYPES,
        locationRestriction: { circle: { center, radius: LANDMARK_RADIUS_M } },
      },
      "places.displayName,places.location",
    ),
  ]);
  // Both failed: not known, and not cached, so the next session tries again.
  if (closest === undefined && famous === undefined) return undefined;
  const area = (closest?.[0]?.addressComponents ?? [])
    .filter((c) => c.shortText && c.types.some((t) => AREA_TYPES.includes(t)))
    .map((c) => c.shortText as string);
  const top = famous?.[0];
  const landmark =
    top?.displayName && top.location
      ? { name: top.displayName.text, meters: metersBetween(at, top.location) }
      : undefined;
  const said = describePlace([...new Set(area)], landmark);
  if (placeCache.size >= PLACE_CACHE_MAX) placeCache.clear();
  placeCache.set(key, said);
  return said;
}

/** For tests: forget every cached place. */
export function clearPlaceCache(): void {
  placeCache.clear();
}

/** A browser fix ("lat,lng") as numbers; undefined for anything else. */
export function coordsOf(text: string | undefined): Coords | undefined {
  const pair = coordinatePair(text);
  return pair ? { latitude: Number(pair[1]), longitude: Number(pair[2]) } : undefined;
}
