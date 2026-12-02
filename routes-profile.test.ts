import { createRouteContext } from "@alexkroman1/aai/testing";
import { describe, expect, test } from "vitest";
import { routes } from "./routes.ts";
import { refusal, request, routeAt } from "./test-routes.ts";
import { installFakeSupabase, SUPABASE_ENV } from "./test-supabase.ts";

// The page's profile routes (GET/PUT /api/profile, PUT /api/timezone): each reads and
// writes only the signed-in user's rows, shows the phone only as its last digits, and a
// bad field (an unknown zone, a malformed email, an address Google can't find) is a 400
// that saves nothing — not even the good fields beside it. Also the door every page route
// shares: no ?client=, no answer.

const env = { ...SUPABASE_ENV, GOOGLE_PLACES_API_KEY: "gp-test" };
const ctx = createRouteContext({ env });

const row = (client_id: string, key: string, value: string) => ({ client_id, key, value });
const seed = () => ({
  profile: [
    row("u_me", "name", "Sam"),
    row("u_me", "phone", "+14155550134"),
    row("u_me", "timezone", "America/Chicago"),
    row("u_other", "name", "Kim"),
    row("u_other", "email", "kim@example.com"),
    row("u_other", "home_address", "1 Other St"),
  ],
});

/** The user's profile rows as key → value. */
const profileOf = (db: ReturnType<typeof installFakeSupabase>, clientId: string) =>
  Object.fromEntries(
    (db.tables.profile ?? [])
      .filter((r) => r.client_id === clientId)
      .map((r) => [String(r.key), String(r.value)]),
  );

/** Google Places answering every text search with `places`. */
const placesAnswering = (places: unknown[]) => [
  (req: { host: string }) =>
    req.host === "places.googleapis.com" ? { body: { places } } : undefined,
];

describe("every page route", () => {
  test("refuses a request that names no signed-in user, touching nothing", async () => {
    const db = installFakeSupabase(seed());
    const page = Object.keys(routes).filter((k) => k !== "POST /composio/webhook");
    expect(page.length).toBeGreaterThan(10);
    for (const key of page) {
      const out = await refusal(routeAt(key)(request(key), ctx));
      expect(out.status, key).toBe(400);
    }
    expect(db.requests()).toEqual([]);
  });
});

describe("GET /profile", () => {
  test("is the signed-in user's own, with only the phone's last four digits", async () => {
    const db = installFakeSupabase(seed());
    const out = await routeAt("GET /profile")(request("GET /profile", { clientId: "u_me" }), ctx);
    expect(out).toEqual({ name: "Sam", home_address: "", phone_last4: "0134", email: "" });
    expect(JSON.stringify(out)).not.toContain("+1415");
    expect(db.requests()).toEqual(["GET /profile?client_id=eq.u_me&select=key,value"]);
  });

  test("a user with nothing saved sees blanks, not another user's fields", async () => {
    installFakeSupabase(seed());
    const out = await routeAt("GET /profile")(request("GET /profile", { clientId: "u_new" }), ctx);
    expect(out).toEqual({ name: "", home_address: "", phone_last4: "", email: "" });
  });
});

describe("PUT /timezone", () => {
  const put = (clientId: string, timezone: string) =>
    routeAt("PUT /timezone")(request("PUT /timezone", { clientId, body: { timezone } }), ctx);

  test("saves a changed zone on the user's own profile only", async () => {
    const db = installFakeSupabase(seed());
    expect(await put("u_me", "Europe/Paris")).toEqual({ timezone: "Europe/Paris" });
    expect(profileOf(db, "u_me").timezone).toBe("Europe/Paris");
    expect(profileOf(db, "u_other").timezone).toBeUndefined();
  });

  test("an unchanged zone is not written again", async () => {
    const db = installFakeSupabase(seed());
    expect(await put("u_me", "America/Chicago")).toEqual({ timezone: "America/Chicago" });
    expect(db.requests().filter((r) => !r.startsWith("GET"))).toEqual([]);
  });

  test("a zone that isn't one is a 400 and saves nothing", async () => {
    const db = installFakeSupabase(seed());
    expect(await refusal(put("u_me", "Mars/Olympus"))).toEqual({
      status: 400,
      error: "not a time zone",
    });
    expect(db.requests()).toEqual([]);
  });
});

describe("PUT /profile", () => {
  const put = (body: unknown, clientId = "u_me") =>
    routeAt("PUT /profile")(request("PUT /profile", { clientId, body }), ctx);

  test("saves the name and a normalized email, and answers the profile as saved", async () => {
    const db = installFakeSupabase(seed());
    const out = await put({ name: "  Samantha ", email: " Sam@Example.COM " });
    expect(out).toEqual({
      name: "Samantha",
      home_address: "",
      phone_last4: "0134",
      email: "sam@example.com",
    });
    expect(profileOf(db, "u_other")).toEqual({
      name: "Kim",
      email: "kim@example.com",
      home_address: "1 Other St",
    });
  });

  test("an address is saved as Google formats it, with its coordinates", async () => {
    const db = installFakeSupabase(
      seed(),
      placesAnswering([
        {
          location: { latitude: 41.88, longitude: -87.63 },
          formattedAddress: "233 S Wacker Dr, Chicago, IL 60606, USA",
        },
      ]),
    );
    const out = await put({ home_address: "willis tower" });
    expect(out).toMatchObject({ home_address: "233 S Wacker Dr, Chicago, IL 60606, USA" });
    expect(profileOf(db, "u_me")).toMatchObject({
      home_address: "233 S Wacker Dr, Chicago, IL 60606, USA",
      home_coords: "41.88,-87.63",
    });
    const search = db.net.hits.find((h) => h.host === "places.googleapis.com");
    expect(search?.json).toMatchObject({ textQuery: "willis tower" });
  });

  test("an address Google can't find is a 400, and the name beside it isn't saved", async () => {
    const db = installFakeSupabase(seed(), placesAnswering([]));
    const out = await refusal(put({ name: "Samantha", home_address: "nowhere at all" }));
    expect(out.status).toBe(400);
    expect(out.error).toMatch(/^Couldn't find that address: /);
    expect(profileOf(db, "u_me").name).toBe("Sam");
    expect(db.requests().filter((r) => !r.startsWith("GET"))).toEqual([]);
  });

  test("a malformed email is a 400 and saves nothing", async () => {
    const db = installFakeSupabase(seed());
    expect(await refusal(put({ name: "Samantha", email: "sam at example" }))).toEqual({
      status: 400,
      error: "That isn't an email address.",
    });
    expect(db.requests()).toEqual([]);
  });

  test("blank fields clear them: the name, the email, the address and its coordinates", async () => {
    const db = installFakeSupabase({
      profile: [
        ...seed().profile,
        row("u_me", "email", "sam@example.com"),
        row("u_me", "home_address", "1 My St"),
        row("u_me", "home_coords", "1,2"),
      ],
    });
    const out = await put({ name: "", email: "", home_address: "" });
    expect(out).toEqual({ name: "", home_address: "", phone_last4: "0134", email: "" });
    expect(profileOf(db, "u_me")).toEqual({ phone: "+14155550134", timezone: "America/Chicago" });
    expect(profileOf(db, "u_other").home_address).toBe("1 Other St");
  });

  test("fields left out are left alone", async () => {
    const db = installFakeSupabase(seed());
    await put({});
    expect(profileOf(db, "u_me")).toEqual({
      name: "Sam",
      phone: "+14155550134",
      timezone: "America/Chicago",
    });
  });

  test("a field past its length is refused at the door", async () => {
    const db = installFakeSupabase(seed());
    expect((await refusal(put({ name: "x".repeat(81) }))).status).toBe(400);
    expect(db.requests()).toEqual([]);
  });
});
