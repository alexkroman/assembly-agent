import type { FetchRouteHandler } from "@alexkroman1/aai/testing";
import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { describe, expect, test } from "vitest";
import { installFakeSupabase, profileRows, SUPABASE_ENV } from "./test/helpers/supabase.ts";
import placeDetails, { describePlace, localTime } from "./tools/place_details.ts";

// The Places skill's one-place lookup (tools/place_details.ts): the best match for what
// they named, leaning toward where they are, said back as what a voice answer needs.
// Hours in the place's own clock, amenities in plain words, reviews cut short, and
// Google's refusals as failures the model can say.

const env = { ...SUPABASE_ENV, GOOGLE_PLACES_API_KEY: "g-test" };

const TARTINE = {
  displayName: { text: "Tartine Bakery" },
  formattedAddress: "600 Guerrero St, San Francisco, CA 94110, USA",
  primaryTypeDisplayName: { text: "Bakery" },
  nationalPhoneNumber: "(415) 487-2600",
  businessStatus: "OPERATIONAL",
  utcOffsetMinutes: -480,
  currentOpeningHours: {
    openNow: true,
    nextCloseTime: "2026-12-04T01:00:00Z",
    nextOpenTime: "2026-12-04T16:30:00Z",
    weekdayDescriptions: ["Monday: 8:00 AM – 5:00 PM"],
  },
  rating: 4.5,
  userRatingCount: 9000,
  priceLevel: "PRICE_LEVEL_MODERATE",
  editorialSummary: { text: "Beloved bakery known for its morning buns." },
  reviews: [
    { rating: 5, relativePublishTimeDescription: "a week ago", text: { text: "x".repeat(300) } },
    { rating: 4, text: { text: "Long line, worth it." } },
    { rating: 3 },
    { rating: 2, text: { text: "Pricey." } },
    { rating: 1, text: { text: "never read: past the third" } },
  ],
  takeout: true,
  dineIn: true,
  delivery: false,
  reservable: false,
  allowsDogs: true,
  parkingOptions: { paidStreetParking: true, freeParkingLot: false },
  accessibilityOptions: { wheelchairAccessibleEntrance: true },
  paymentOptions: { acceptsCreditCards: true, acceptsNfc: true },
  googleMapsUri: "https://maps.google.com/?cid=1",
};

function google(answer: { status?: number; body?: unknown }): FetchRouteHandler {
  return (req) => (req.host === "places.googleapis.com" ? answer : undefined);
}

function backend(answer: { status?: number; body?: unknown }, profile = {}) {
  return installFakeSupabase({ profile: profileRows("u_sam", profile) }, [google(answer)]);
}

const asSam = (extra: { clientLocation?: string } = {}) =>
  createToolContext({ env, clientId: "u_sam", ...extra });

const searches = (fake: ReturnType<typeof backend>) =>
  fake.net.to("places.googleapis.com").map((h) => h.json as Record<string, unknown>);

describe("place_details", () => {
  test("says one place back as a voice answer needs it", async () => {
    backend({ body: { places: [TARTINE] } });
    const out = await runTool(placeDetails, { place: "Tartine, Guerrero St" }, asSam());
    expect(out).toEqual({
      name: "Tartine Bakery",
      type: "Bakery",
      address: "600 Guerrero St, San Francisco, CA 94110, USA",
      phone: "(415) 487-2600",
      openNow: true,
      closes: "Thursday 5 PM",
      hoursThisWeek: ["Monday: 8:00 AM – 5:00 PM"],
      rating: 4.5,
      ratingCount: 9000,
      priceLevel: "moderate",
      summary: "Beloved bakery known for its morning buns.",
      offers: ["dine-in", "takeout", "dogs allowed"],
      doesNotOffer: ["delivery", "reservations"],
      parking: ["paid street parking"],
      wheelchairAccessible: true,
      payment: "cards and tap to pay",
      reviews: [
        { stars: 5, when: "a week ago", said: `${"x".repeat(240)}…` },
        { stars: 4, said: "Long line, worth it." },
        { stars: 2, said: "Pricey." },
      ],
      mapsUrl: "https://maps.google.com/?cid=1",
    });
  });

  test("asks for the best match only, with a fixed field mask, near where they are", async () => {
    const fake = backend({ body: { places: [TARTINE] } });
    await runTool(
      placeDetails,
      { place: "the Trader Joe's" },
      asSam({ clientLocation: "41.9,-87.6" }),
    );
    expect(searches(fake)).toEqual([
      {
        textQuery: "the Trader Joe's",
        pageSize: 1,
        locationBias: {
          circle: { center: { latitude: 41.9, longitude: -87.6 }, radius: 15_000 },
        },
      },
    ]);
    const mask = fake.net.to("places.googleapis.com")[0]?.headers["x-goog-fieldmask"] ?? "";
    expect(mask).toContain("places.reviews");
    expect(mask).toContain("places.currentOpeningHours");
  });

  test("with no location and no home, searches without a bias", async () => {
    const fake = backend({ body: { places: [TARTINE] } });
    await runTool(placeDetails, { place: "Tartine" }, asSam());
    expect(searches(fake)).toEqual([{ textQuery: "Tartine", pageSize: 1 }]);
  });

  test("nothing found, and a refusal, are failures the model can say", async () => {
    backend({ body: {} });
    expect(await runTool(placeDetails, { place: "Nowhere Diner" }, asSam())).toMatchObject({
      error: expect.stringContaining('Could not find a place matching "Nowhere Diner"'),
    });

    backend({ status: 403, body: { error: { message: "API key not valid. Pass a key." } } });
    expect(await runTool(placeDetails, { place: "Tartine" }, asSam())).toMatchObject({
      error: "Place lookup failed: API key not valid",
    });
  });
});

describe("how a place is said", () => {
  test("closed now says when it next opens, and a closure is named", () => {
    expect(
      describePlace({
        displayName: { text: "Shut" },
        businessStatus: "CLOSED_TEMPORARILY",
        utcOffsetMinutes: 60,
        currentOpeningHours: { openNow: false, nextOpenTime: "2026-12-05T08:30:00Z" },
      }),
    ).toEqual({
      name: "Shut",
      status: "closed temporarily",
      openNow: false,
      opens: "Saturday 9:30 AM",
    });
  });

  test("payment: cash only, no cards, or unknown", () => {
    expect(describePlace({ paymentOptions: { acceptsCashOnly: true } }).payment).toBe("cash only");
    expect(describePlace({ paymentOptions: { acceptsCreditCards: false } }).payment).toBe(
      "no cards",
    );
    expect(describePlace({ paymentOptions: { acceptsCreditCards: true } }).payment).toBe("cards");
    expect(describePlace({ paymentOptions: {} })).toEqual({});
  });

  test("an unspecified price or status, and an unknown entrance, say nothing", () => {
    expect(
      describePlace({
        priceLevel: "PRICE_LEVEL_UNSPECIFIED",
        businessStatus: "BUSINESS_STATUS_UNSPECIFIED",
        accessibilityOptions: { wheelchairAccessibleRestroom: false },
      }),
    ).toEqual({ wheelchairAccessible: false });
  });

  test("local time: midnight and noon, and nothing without an instant or offset", () => {
    expect(localTime("2026-12-03T00:00:00Z", 0)).toBe("Thursday 12 AM");
    expect(localTime("2026-12-03T12:05:00Z", 0)).toBe("Thursday 12:05 PM");
    expect(localTime(undefined, 0)).toBeUndefined();
    expect(localTime("2026-12-03T00:00:00Z", undefined)).toBeUndefined();
  });
});
