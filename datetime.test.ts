import { createToolContext, runTool } from "@alexkroman1/aai/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { installFakeSupabase, profileRows, SUPABASE_ENV } from "./test-supabase.ts";
import datetime, {
  addBusinessDays,
  addMonths,
  businessDaysBetween,
  formatOffset,
  isoWeek,
  isZone,
  parseDay,
  wallToInstant,
} from "./tools/datetime.ts";

// The datetime tool (Muse's "compute with real calendar tooling rather than memory"):
// today is the user's today, in their saved zone; dates are calendar days, so a
// daylight-saving change never moves one; and anything the model gets wrong (a zone
// that isn't one, Feb 30) comes back as a failure it can say, not a made-up answer.

// Thursday, Dec 3 2026, 06:30 UTC: still Wednesday evening in Los Angeles.
const NOW = Date.UTC(2026, 11, 3, 6, 30);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const asSam = () => createToolContext({ env: SUPABASE_ENV, clientId: "u_sam" });
const inLA = () =>
  installFakeSupabase({ profile: profileRows("u_sam", { timezone: "America/Los_Angeles" }) });

describe("now", () => {
  test("is their clock, in their saved zone", async () => {
    inLA();
    const out = await runTool(datetime, { operation: "now" }, asSam());
    expect(out).toMatchObject({
      zone: "America/Los_Angeles",
      date: "2026-12-02",
      time: "22:30",
      weekday: "Wednesday",
      spoken: "10:30 PM, Wednesday, December 2, 2026",
      utcOffset: "-08:00",
      yourZone: "America/Los_Angeles",
    });
  });

  test("somewhere else when a zone is named", async () => {
    inLA();
    const out = await runTool(datetime, { operation: "now", zone: "Asia/Kolkata" }, asSam());
    expect(out).toMatchObject({ date: "2026-12-03", time: "12:00", utcOffset: "+05:30" });
  });

  test("with no saved zone, or nobody signed in, the server's", async () => {
    installFakeSupabase({});
    const server = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(await runTool(datetime, { operation: "now" }, asSam())).toMatchObject({
      zone: server,
    });
    expect(
      await runTool(datetime, { operation: "now" }, createToolContext({ env: SUPABASE_ENV })),
    ).toMatchObject({ zone: server });
  });

  test("a profile that can't be read falls back to the server's zone", async () => {
    installFakeSupabase({}, [
      (req) =>
        req.host === "supabase.test" ? { status: 500, body: { message: "down" } } : undefined,
    ]);
    expect(await runTool(datetime, { operation: "now" }, asSam())).toMatchObject({
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
  });

  test("a saved zone Intl doesn't know is ignored, and a named one is refused", async () => {
    installFakeSupabase({ profile: profileRows("u_sam", { timezone: "Mars/Olympus" }) });
    const server = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(await runTool(datetime, { operation: "now" }, asSam())).toMatchObject({
      zone: server,
    });
    expect(await runTool(datetime, { operation: "now", zone: "Gotham" }, asSam())).toMatchObject({
      error: expect.stringContaining("not a time zone"),
    });
  });
});

describe("convert", () => {
  test("3 PM in London is 10 AM in New York, today in London", async () => {
    inLA();
    const out = await runTool(
      datetime,
      {
        operation: "convert",
        time: "15:00",
        from_zone: "Europe/London",
        to_zone: "America/New_York",
      },
      asSam(),
    );
    expect(out).toMatchObject({
      from: { date: "2026-12-03", time: "15:00" },
      to: { date: "2026-12-03", time: "10:00", spoken: "10:00 AM, Thursday, December 3, 2026" },
      dayShift: "same day",
    });
  });

  test("into their own zone when to_zone is left out, across midnight", async () => {
    inLA();
    const out = await runTool(
      datetime,
      { operation: "convert", time: "09:00", date: "2026-07-01", from_zone: "Asia/Tokyo" },
      asSam(),
    );
    expect(out).toMatchObject({
      to: { zone: "America/Los_Angeles", date: "2026-06-30", time: "17:00" },
      dayShift: "the day before",
    });
    const east = await runTool(
      datetime,
      { operation: "convert", time: "20:00", date: "2026-07-01", to_zone: "Asia/Tokyo" },
      asSam(),
    );
    expect(east).toMatchObject({
      to: { date: "2026-07-02", time: "12:00" },
      dayShift: "the next day",
    });
  });

  test("refuses a bad zone, a missing or impossible time, a bad date", async () => {
    inLA();
    const run = (args: Record<string, string>) =>
      runTool(datetime, { operation: "convert", ...args }, asSam());
    expect(await run({ time: "10:00", from_zone: "Nowhere" })).toMatchObject({
      error: expect.stringContaining('"Nowhere"'),
    });
    expect(await run({ time: "10:00", to_zone: "Elsewhere" })).toMatchObject({
      error: expect.stringContaining('"Elsewhere"'),
    });
    expect(await run({})).toMatchObject({ error: expect.stringContaining("needs a time") });
    expect(await run({ time: "25:00" })).toMatchObject({
      error: expect.stringContaining("not a time"),
    });
    expect(await run({ time: "10:00", date: "2026-02-30" })).toMatchObject({
      error: expect.stringContaining("not a calendar date"),
    });
  });
});

describe("date_info", () => {
  test("names the weekday, ISO week, day of year and how far off it is", async () => {
    inLA();
    const out = await runTool(datetime, { operation: "date_info", date: "2027-07-04" }, asSam());
    expect(out).toMatchObject({
      weekday: "Sunday",
      spoken: "Sunday, July 4, 2027",
      isoWeek: 26,
      dayOfYear: 185,
      leapYear: false,
      daysFromToday: 214,
      relative: "in 214 days",
    });
  });

  test("today, tomorrow, yesterday and the past, from their today", async () => {
    inLA();
    const info = (date?: string) =>
      runTool(datetime, { operation: "date_info", ...(date ? { date } : {}) }, asSam());
    expect(await info()).toMatchObject({ date: "2026-12-02", relative: "today" });
    expect(await info("2026-12-03")).toMatchObject({ relative: "tomorrow" });
    expect(await info("2026-12-01")).toMatchObject({ relative: "yesterday" });
    expect(await info("2026-11-02")).toMatchObject({ relative: "30 days ago" });
    expect(await info("2028-02-29")).toMatchObject({ weekday: "Tuesday", leapYear: true });
    expect(await info("2026-13-01")).toMatchObject({ error: expect.any(String) });
  });
});

describe("add", () => {
  test("days, weeks, months, years and business days", async () => {
    inLA();
    type Unit = "days" | "weeks" | "months" | "years" | "business_days";
    const add = (amount: number, unit: Unit, date?: string) =>
      runTool(datetime, { operation: "add", amount, unit, ...(date ? { date } : {}) }, asSam());
    expect(await add(90, "days")).toMatchObject({ from: "2026-12-02", date: "2027-03-02" });
    expect(await add(-2, "weeks", "2026-12-20")).toMatchObject({ date: "2026-12-06" });
    expect(await add(1, "months", "2027-01-31")).toMatchObject({ date: "2027-02-28" });
    expect(await add(1, "years", "2028-02-29")).toMatchObject({ date: "2029-02-28" });
    expect(await add(3, "business_days", "2026-12-04")).toMatchObject({
      date: "2026-12-09",
      weekday: "Wednesday",
    });
  });

  test("needs an amount and a unit, and a real date", async () => {
    inLA();
    expect(await runTool(datetime, { operation: "add", amount: 3 }, asSam())).toMatchObject({
      error: expect.stringContaining("amount and a unit"),
    });
    expect(
      await runTool(datetime, { operation: "add", amount: 1, unit: "days", date: "soon" }, asSam()),
    ).toMatchObject({ error: expect.stringContaining("not a calendar date") });
  });
});

describe("between", () => {
  test("days, weeks and business days until a date", async () => {
    inLA();
    const out = await runTool(datetime, { operation: "between", to_date: "2026-12-25" }, asSam());
    expect(out).toMatchObject({ days: 23, weeks: { whole: 3, andDays: 2 }, businessDays: 17 });
    expect(
      await runTool(
        datetime,
        { operation: "between", date: "2026-12-25", to_date: "2026-12-18" },
        asSam(),
      ),
    ).toMatchObject({ days: -7, businessDays: -5 });
  });

  test("needs a real to_date and a real date", async () => {
    inLA();
    const run = (args: Record<string, string>) =>
      runTool(datetime, { operation: "between", ...args }, asSam());
    expect(await run({})).toMatchObject({ error: expect.stringContaining("to_date") });
    expect(await run({ to_date: "Christmas" })).toMatchObject({ error: expect.any(String) });
    expect(await run({ date: "x", to_date: "2026-12-25" })).toMatchObject({
      error: expect.any(String),
    });
  });
});

describe("next_weekday", () => {
  test("the coming one, never today, or the one after", async () => {
    inLA(); // Wednesday, Dec 2 there.
    const next = (weekday: string, skip?: boolean) =>
      runTool(
        datetime,
        { operation: "next_weekday", weekday, ...(skip ? { skip_this_week: true } : {}) },
        asSam(),
      );
    expect(await next("friday")).toMatchObject({ date: "2026-12-04", relative: "in 2 days" });
    expect(await next("wednesday")).toMatchObject({ date: "2026-12-09" });
    expect(await next("friday", true)).toMatchObject({ date: "2026-12-11" });
    expect(await runTool(datetime, { operation: "next_weekday" }, asSam())).toMatchObject({
      error: expect.stringContaining("weekday"),
    });
  });
});

describe("the calendar math", () => {
  test("ISO weeks at year ends", () => {
    expect(isoWeek(parseDay("2026-12-31")!)).toBe(53);
    expect(isoWeek(parseDay("2027-01-01")!)).toBe(53);
    expect(isoWeek(parseDay("2027-01-04")!)).toBe(1);
  });

  test("months clamp to the month's end, backwards too", () => {
    expect(addMonths(parseDay("2026-03-31")!, -1)).toEqual({ year: 2026, month: 2, day: 28 });
    expect(addMonths(parseDay("2026-01-15")!, -13)).toEqual({ year: 2024, month: 12, day: 15 });
  });

  test("business days skip weekends either way", () => {
    expect(addBusinessDays(parseDay("2026-12-07")!, -1)).toEqual({ year: 2026, month: 12, day: 4 });
    expect(addBusinessDays(parseDay("2026-12-05")!, 1)).toEqual({ year: 2026, month: 12, day: 7 });
    expect(businessDaysBetween(parseDay("2026-12-05")!, parseDay("2026-12-06")!)).toBe(0);
  });

  test("a wall time across a daylight-saving change", () => {
    // New York springs forward at 2:00 AM on Mar 8 2026: 2:30 never happens.
    const gap = wallToInstant(parseDay("2026-03-08")!, 2, 30, "America/New_York");
    expect(new Date(gap).toISOString()).toBe("2026-03-08T07:30:00.000Z");
    // 3:30 that morning is EDT already.
    const after = wallToInstant(parseDay("2026-03-08")!, 3, 30, "America/New_York");
    expect(new Date(after).toISOString()).toBe("2026-03-08T07:30:00.000Z");
    // It falls back at 2:00 AM on Nov 1 2026: 1:30 happens twice; the first is EDT.
    const twice = wallToInstant(parseDay("2026-11-01")!, 1, 30, "America/New_York");
    expect(new Date(twice).toISOString()).toBe("2026-11-01T05:30:00.000Z");
  });

  test("zones and offsets", () => {
    expect(isZone("Europe/Paris")).toBe(true);
    expect(isZone("Paris")).toBe(false);
    expect(formatOffset(-210)).toBe("-03:30");
    expect(formatOffset(0)).toBe("+00:00");
  });
});
