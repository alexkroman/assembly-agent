import {
  requireEnv,
  sessionClientLocation,
  type ToolContext,
  type ToolFailure,
  toolFailure,
} from "@alexkroman1/aai";
import type { EnvContext } from "@alexkroman1/aai/step";
import { HttpError, isRecord, isToolFailure, jsonClient } from "@alexkroman1/aai/utils";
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
