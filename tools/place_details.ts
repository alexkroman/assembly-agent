import { tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { askGoogle, locate, placesApi } from "../google.ts";

// The Places skill's second half. The `google_places` builtin FINDS places: a list, each
// with its address, phone, rating, hours and drive time. This answers about ONE place, the
// things a list leaves out: when it closes or next opens (holiday hours included), what it
// offers (reservations, delivery, takeout, outdoor seating, vegetarian food, kids, dogs),
// parking, wheelchair access, how it takes payment, and what people say about it.
//
// One Places text search, its best match only, on the `google_places` key. The field
// mask is fixed here, not chosen by the model: Google bills by the fields asked for, and
// reviews and amenities are its top (Enterprise + Atmosphere) tier, so this runs only for
// a question about one place, never to list them. Results lean toward where they are (the
// page's live location, else home) so "the Trader Joe's" means the one nearby.

const FIELD_MASK = [
  "displayName",
  "formattedAddress",
  "primaryTypeDisplayName",
  "nationalPhoneNumber",
  "businessStatus",
  "utcOffsetMinutes",
  "currentOpeningHours",
  "rating",
  "userRatingCount",
  "priceLevel",
  "editorialSummary",
  "reviews",
  "reservable",
  "dineIn",
  "takeout",
  "delivery",
  "curbsidePickup",
  "outdoorSeating",
  "servesVegetarianFood",
  "goodForChildren",
  "allowsDogs",
  "parkingOptions",
  "accessibilityOptions",
  "paymentOptions",
  "googleMapsUri",
]
  .map((f) => `places.${f}`)
  .join(",");

/** "Near" for a home speaker, as the builtin has it. */
const BIAS_RADIUS_M = 15_000;
/** Reviews are read aloud as a gist: a few, each cut short. */
const MAX_REVIEWS = 3;
const REVIEW_CHARS = 240;

const flags = (...keys: string[]) =>
  z.object(Object.fromEntries(keys.map((k) => [k, z.boolean().optional()]))).optional();

const Place = z.object({
  displayName: z.object({ text: z.string() }).optional(),
  formattedAddress: z.string().optional(),
  primaryTypeDisplayName: z.object({ text: z.string() }).optional(),
  nationalPhoneNumber: z.string().optional(),
  businessStatus: z.string().optional(),
  utcOffsetMinutes: z.number().optional(),
  currentOpeningHours: z
    .object({
      openNow: z.boolean().optional(),
      nextOpenTime: z.string().optional(),
      nextCloseTime: z.string().optional(),
      weekdayDescriptions: z.array(z.string()).optional(),
    })
    .optional(),
  rating: z.number().optional(),
  userRatingCount: z.number().optional(),
  priceLevel: z.string().optional(),
  editorialSummary: z.object({ text: z.string() }).optional(),
  reviews: z
    .array(
      z.object({
        rating: z.number().optional(),
        relativePublishTimeDescription: z.string().optional(),
        text: z.object({ text: z.string() }).optional(),
      }),
    )
    .optional(),
  reservable: z.boolean().optional(),
  dineIn: z.boolean().optional(),
  takeout: z.boolean().optional(),
  delivery: z.boolean().optional(),
  curbsidePickup: z.boolean().optional(),
  outdoorSeating: z.boolean().optional(),
  servesVegetarianFood: z.boolean().optional(),
  goodForChildren: z.boolean().optional(),
  allowsDogs: z.boolean().optional(),
  parkingOptions: flags(
    "freeParkingLot",
    "paidParkingLot",
    "freeStreetParking",
    "paidStreetParking",
    "valetParking",
    "freeGarageParking",
    "paidGarageParking",
  ),
  accessibilityOptions: flags("wheelchairAccessibleEntrance", "wheelchairAccessibleRestroom"),
  paymentOptions: flags("acceptsCreditCards", "acceptsCashOnly", "acceptsNfc"),
  googleMapsUri: z.string().optional(),
});
type Place = z.infer<typeof Place>;

const SearchResponse = z.object({ places: z.array(Place).optional() });

/** What a place does or doesn't do, in the words they'd use. */
const SERVICES = {
  dineIn: "dine-in",
  takeout: "takeout",
  delivery: "delivery",
  curbsidePickup: "curbside pickup",
  reservable: "reservations",
  outdoorSeating: "outdoor seating",
  servesVegetarianFood: "vegetarian options",
  goodForChildren: "good for kids",
  allowsDogs: "dogs allowed",
} as const satisfies Partial<Record<keyof Place, string>>;

const PARKING: Record<string, string> = {
  freeParkingLot: "free lot",
  paidParkingLot: "paid lot",
  freeStreetParking: "free street parking",
  paidStreetParking: "paid street parking",
  valetParking: "valet",
  freeGarageParking: "free garage",
  paidGarageParking: "paid garage",
};

/** The keys of `options` that are true, as `names` says them. */
const named = (options: Record<string, boolean | undefined> | undefined, names: object) =>
  Object.entries(names).flatMap(([k, say]) => (options?.[k] ? [String(say)] : []));

/** An RFC3339 instant as the place's own wall clock: "Friday 9 PM", "Saturday 10:30 AM". */
export function localTime(instant: string | undefined, offsetMinutes: number | undefined) {
  const at = Date.parse(instant ?? "");
  if (!Number.isFinite(at) || offsetMinutes === undefined) return;
  const t = new Date(at + offsetMinutes * 60_000);
  const day = t.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" });
  const h = t.getUTCHours();
  const m = t.getUTCMinutes();
  const clock = `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""}`;
  return `${day} ${clock} ${h < 12 ? "AM" : "PM"}`;
}

/** `PRICE_LEVEL_MODERATE` → `moderate`, as the builtin says it. */
const price = (level: string | undefined) =>
  level && level !== "PRICE_LEVEL_UNSPECIFIED"
    ? level
        .replace(/^PRICE_LEVEL_/, "")
        .toLowerCase()
        .replace(/_/g, " ")
    : undefined;

/** `CLOSED_PERMANENTLY` → `closed permanently`; nothing for an open business. */
const closure = (status: string | undefined) =>
  status && status !== "OPERATIONAL" && status !== "BUSINESS_STATUS_UNSPECIFIED"
    ? status.toLowerCase().replace(/_/g, " ")
    : undefined;

const clip = (text: string) =>
  text.length > REVIEW_CHARS ? `${text.slice(0, REVIEW_CHARS).trimEnd()}…` : text;

/** Drops undefined and empty-list fields, so the model reads only what Google knew. */
const known = (o: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length)),
  );

export function describePlace(p: Place) {
  const hours = p.currentOpeningHours;
  const services = Object.entries(SERVICES);
  const access = p.accessibilityOptions;
  const pay = p.paymentOptions;
  return known({
    name: p.displayName?.text,
    type: p.primaryTypeDisplayName?.text,
    address: p.formattedAddress,
    phone: p.nationalPhoneNumber,
    status: closure(p.businessStatus),
    openNow: hours?.openNow,
    // Google's next close and open already count holiday and special hours.
    closes: hours?.openNow ? localTime(hours.nextCloseTime, p.utcOffsetMinutes) : undefined,
    opens: hours?.openNow === false ? localTime(hours.nextOpenTime, p.utcOffsetMinutes) : undefined,
    hoursThisWeek: hours?.weekdayDescriptions,
    rating: p.rating,
    ratingCount: p.userRatingCount,
    priceLevel: price(p.priceLevel),
    summary: p.editorialSummary?.text,
    offers: services.filter(([k]) => p[k as keyof typeof SERVICES] === true).map(([, s]) => s),
    doesNotOffer: services
      .filter(([k]) => p[k as keyof typeof SERVICES] === false)
      .map(([, s]) => s),
    parking: named(p.parkingOptions, PARKING),
    wheelchairAccessible:
      access?.wheelchairAccessibleEntrance ?? access?.wheelchairAccessibleRestroom,
    payment: pay?.acceptsCashOnly
      ? "cash only"
      : pay?.acceptsCreditCards === undefined
        ? undefined
        : pay.acceptsCreditCards
          ? `cards${pay.acceptsNfc ? " and tap to pay" : ""}`
          : "no cards",
    reviews: (p.reviews ?? [])
      .filter((r) => r.text?.text)
      .slice(0, MAX_REVIEWS)
      .map((r) =>
        known({
          stars: r.rating,
          when: r.relativePublishTimeDescription,
          said: clip(String(r.text?.text)),
        }),
      ),
    mapsUrl: p.googleMapsUri,
  });
}

export default tool({
  description:
    "Everything about ONE place: when it closes or next opens (holiday hours included), " +
    "its hours this week, whether it takes reservations, delivers, does takeout, has " +
    "outdoor seating, vegetarian food, is good for kids or allows dogs, parking, " +
    "wheelchair access, payment, a short summary and a few recent reviews. Use " +
    "google_places to find or compare places; use this for a question about one of them.",
  inputSchema: z.object({
    place: z
      .string()
      .min(1)
      .describe(
        "The one place, as specifically as you know it: its name plus the street, " +
          "neighborhood or city when known, e.g. 'Tartine Bakery, Guerrero St, San " +
          "Francisco' or 'the Costco in Mountain View'. Copy the name and address from a " +
          "google_places result when there was one.",
      ),
  }),
  async execute({ place }, ctx) {
    // A bias, not a limit: a place named in another city still finds that city. With no
    // location and no home, Google just searches without one.
    const near = await locate(undefined, ctx);
    const res = await askGoogle("Place lookup", () =>
      placesApi(
        ctx,
        "POST",
        "/places:searchText",
        {
          textQuery: place,
          pageSize: 1,
          locationBias: isToolFailure(near)
            ? undefined
            : {
                circle: {
                  center: { latitude: near.latitude, longitude: near.longitude },
                  radius: BIAS_RADIUS_M,
                },
              },
        },
        { headers: { "x-goog-fieldmask": FIELD_MASK } },
      ),
    );
    if (isToolFailure(res)) return res;
    const found = SearchResponse.parse(res).places?.[0];
    if (!found) return toolFailure(`Could not find a place matching "${place}".`);
    return describePlace(found);
  },
});
