import { describe, expect, test } from "vitest";
import { renderContext } from "./context.ts";
import { dayIn, isTimeZone, wallClock, zonedInstant } from "./local-time.ts";
import { reminderDueAt, spokenDue } from "./shared.ts";

// A user in Los Angeles talking to a server in UTC: "at five" is 5 PM in LA.
const LA = "America/Los_Angeles";
// 2026-12-01 20:00 UTC = 12:00 PM in LA (PST, UTC-8).
const NOON_LA = new Date(Date.UTC(2026, 11, 1, 20, 0));

describe("the user's timezone", () => {
  test("knows a real zone from junk", () => {
    expect(isTimeZone(LA)).toBe(true);
    expect(isTimeZone("Mars/Olympus")).toBe(false);
    expect(isTimeZone("")).toBe(false);
  });

  test("a wall-clock time in their zone is the right instant, across DST", () => {
    expect(
      new Date(
        zonedInstant({ year: 2026, month: 12, day: 1, hour: 17, minute: 0 }, LA),
      ).toISOString(),
    ).toBe("2026-12-02T01:00:00.000Z");
    // July: PDT, UTC-7.
    expect(
      new Date(
        zonedInstant({ year: 2026, month: 7, day: 1, hour: 17, minute: 0 }, LA),
      ).toISOString(),
    ).toBe("2026-07-02T00:00:00.000Z");
    expect(wallClock(NOON_LA, LA)).toMatchObject({ hour: 12, minute: 0, day: 1 });
  });

  test("'at five' is five where they are, and is said back in their time", () => {
    const due = reminderDueAt(NOON_LA, { at: "17:00" }, LA);
    expect(new Date(due ?? 0).toISOString()).toBe("2026-12-02T01:00:00.000Z");
    expect(spokenDue(NOON_LA, due ?? 0, LA)).toBe("5 PM");
    // Already past in LA: tomorrow, by THEIR calendar (it is already Dec 2 in UTC).
    const early = reminderDueAt(NOON_LA, { at: "09:00" }, LA);
    expect(dayIn(new Date(early ?? 0), LA)).toBe("2026-12-02");
    expect(spokenDue(NOON_LA, early ?? 0, LA)).toBe("tomorrow at 9 AM");
  });

  test("the session is told their local time and zone", () => {
    const text = renderContext({
      now: NOON_LA,
      profile: { timezone: LA },
      files: new Map(),
      recent: [],
      older: [],
    });
    expect(text).toContain("12:00 PM");
    expect(text).toContain(`${LA}, their time zone`);
  });

  test("a live location is what 'near me' means", () => {
    const text = renderContext({
      now: NOON_LA,
      files: new Map(),
      recent: [],
      older: [],
      live: "45.5152,-122.6784",
    });
    expect(text).toMatch(/right now at 45\.5152,-122\.6784/);
    expect(text).toMatch(/not their home address/);
  });
});
