import { tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { readProfile, sessionOwner } from "../profile.ts";

// Real calendar tooling, so the model never works a date out in its head. Muse's rule
// ("for any task involving dates, I compute with real calendar tooling rather than
// memory… I never guess the day of the week for a given date") and its search tool's
// `datetime` vertical, done in Node's own Intl instead of a web search: the time in
// another city, a time converted between zones, the weekday of a date, a date some days,
// weeks, months or business days away, how long until a date, and the next Friday.
//
// "Today" and an unnamed zone are THEIR clock (the profile's timezone, which follows the
// browser), else the server's. Dates are plain YYYY-MM-DD calendar days, so the
// arithmetic never crosses a daylight-saving change by an hour.

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;
const WEEKDAY_INPUT = WEEKDAY_NAMES.map((d) => d.toLowerCase()) as [string, ...string[]];
const DAY_MS = 86_400_000;

/** A calendar day, no time and no zone. */
export type Day = { year: number; month: number; day: number };

/** Whether Intl knows the zone (IANA names, "UTC"). */
export function isZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The wall clock in `zone` at an instant. */
export function wallClock(ms: number, zone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    })
      .formatToParts(ms)
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;
  return parts;
}

/** Minutes `zone` is ahead of UTC at an instant. */
export function offsetMinutes(ms: number, zone: string): number {
  const w = wallClock(ms, zone);
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60_000);
}

/** "+05:30", "-08:00", "+00:00". */
export function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

/**
 * The instant a wall-clock time in `zone` names. In a spring-forward gap (2:30 AM that
 * never happens) it lands an hour on, as clocks do; in a fall-back hour, the first one.
 */
export function wallToInstant(day: Day, hour: number, minute: number, zone: string): number {
  const naive = Date.UTC(day.year, day.month - 1, day.day, hour, minute);
  // The offset before the change: the first of a repeated hour, the clock jumping a gap.
  const before = offsetMinutes(naive - DAY_MS / 2, zone);
  const after = offsetMinutes(naive + DAY_MS / 2, zone);
  const first = naive - before * 60_000;
  const second = naive - after * 60_000;
  // Neither reads back in a gap: the old offset carries it past the jump.
  return offsetMinutes(first, zone) !== before && offsetMinutes(second, zone) === after
    ? second
    : first;
}

/** Day → its count of days since 1970-01-01. */
const epochDay = (d: Day) => Date.UTC(d.year, d.month - 1, d.day) / DAY_MS;

function fromEpochDay(n: number): Day {
  const at = new Date(n * DAY_MS);
  return { year: at.getUTCFullYear(), month: at.getUTCMonth() + 1, day: at.getUTCDate() };
}

export const isoDay = (d: Day) =>
  `${String(d.year).padStart(4, "0")}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;

/** "2026-02-30" and "2026-13-01" are not days. */
export function parseDay(text: string): Day | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!m) return undefined;
  const day = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  return isoDay(fromEpochDay(epochDay(day))) === isoDay(day) ? day : undefined;
}

/** 0 is Sunday. */
export const weekdayIndex = (d: Day) => (((epochDay(d) + 4) % 7) + 7) % 7;

export const isLeapYear = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

/** ISO 8601 week number (weeks start Monday; week 1 holds the year's first Thursday). */
export function isoWeek(d: Day): number {
  const n = epochDay(d);
  const thursday = n - ((weekdayIndex(d) + 6) % 7) + 3;
  const jan1 = epochDay({ year: fromEpochDay(thursday).year, month: 1, day: 1 });
  return Math.floor((thursday - jan1) / 7) + 1;
}

export const addDays = (d: Day, n: number) => fromEpochDay(epochDay(d) + n);

/** Jan 31 plus a month is Feb 28 (or 29): the end of the month, never March. */
export function addMonths(d: Day, n: number): Day {
  const total = d.year * 12 + (d.month - 1) + n;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const last = fromEpochDay(epochDay({ year, month: month + 1, day: 1 }) - 1).day;
  return { year, month, day: Math.min(d.day, last) };
}

const isWeekend = (d: Day) => weekdayIndex(d) === 0 || weekdayIndex(d) === 6;

/** Monday–Friday steps; from a weekend day the first step lands on the next business day. */
export function addBusinessDays(d: Day, n: number): Day {
  const step = n < 0 ? -1 : 1;
  let at = d;
  for (let left = Math.abs(n); left > 0; ) {
    at = addDays(at, step);
    if (!isWeekend(at)) left--;
  }
  return at;
}

/** Weekdays (Mon–Fri) after `from` up to and including `to`; negative when `to` is earlier. */
export function businessDaysBetween(from: Day, to: Day): number {
  const [a, b, sign] = epochDay(to) >= epochDay(from) ? [from, to, 1] : [to, from, -1];
  let count = 0;
  for (let n = epochDay(a) + 1; n <= epochDay(b); n++) if (!isWeekend(fromEpochDay(n))) count++;
  return sign * count;
}

/** The day as said aloud: "Thursday, December 3, 2026". */
export const spokenDay = (d: Day) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(epochDay(d) * DAY_MS);

const spokenTime = (hour: number, minute: number) =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    hour: "numeric",
    minute: "2-digit",
  }).format(Date.UTC(2000, 0, 1, hour, minute));

/** Everything worth saying about a day, relative to `today`. */
function describeDay(d: Day, today: Day) {
  const fromToday = epochDay(d) - epochDay(today);
  return {
    date: isoDay(d),
    weekday: WEEKDAY_NAMES[weekdayIndex(d)],
    spoken: spokenDay(d),
    daysFromToday: fromToday,
    relative:
      fromToday === 0
        ? "today"
        : fromToday === 1
          ? "tomorrow"
          : fromToday === -1
            ? "yesterday"
            : fromToday > 0
              ? `in ${fromToday} days`
              : `${-fromToday} days ago`,
  };
}

/** The clock in `zone` at `ms`, said and written. */
function describeMoment(ms: number, zone: string) {
  const w = wallClock(ms, zone);
  const day = { year: w.year, month: w.month, day: w.day };
  return {
    zone,
    date: isoDay(day),
    time: `${String(w.hour).padStart(2, "0")}:${String(w.minute).padStart(2, "0")}`,
    weekday: WEEKDAY_NAMES[weekdayIndex(day)],
    spoken: `${spokenTime(w.hour, w.minute)}, ${spokenDay(day)}`,
    utcOffset: formatOffset(offsetMinutes(ms, zone)),
  };
}

const zoneField = (who: string) =>
  z
    .string()
    .optional()
    .describe(
      `${who} as an IANA time zone ('America/New_York', 'Europe/London', 'Asia/Tokyo', ` +
        "'UTC'): pick the zone of the city they named. Leave it out for their own time zone.",
    );

const dateField = (what: string) =>
  z.string().optional().describe(`${what}, as YYYY-MM-DD. Leave it out for today.`);

export default tool({
  description:
    "Calendar and clock math, always used instead of working a date out yourself: " +
    "'now' is the time somewhere ('what time is it in Tokyo'); 'convert' moves a time " +
    "between zones ('3 PM London in New York'); 'date_info' is the weekday, week number " +
    "and how far off a date is ('what day is July 4th'); 'add' is a date some days, weeks, " +
    "months, years or business days from another ('90 days from today', '2 weeks before " +
    "the 20th'); 'between' is how long between two dates ('how many days until Christmas'); " +
    "'next_weekday' is the date of the coming weekday ('next Friday').",
  inputSchema: z.object({
    operation: z.enum(["now", "convert", "date_info", "add", "between", "next_weekday"]),
    zone: zoneField("For now and date_info: the place to read the clock in,"),
    from_zone: zoneField("For convert: the zone the time is in,"),
    to_zone: zoneField("For convert: the zone to give it in,"),
    time: z
      .string()
      .regex(/^\d{2}:\d{2}$/, "HH:MM, 24-hour, zero-padded")
      .optional()
      .describe("For convert: the time of day, HH:MM 24-hour (3 PM is 15:00)"),
    date: dateField("For convert, date_info, add and between: the (first) date"),
    to_date: z.string().optional().describe("For between: the second date, YYYY-MM-DD (required)"),
    amount: z
      .number()
      .int()
      .optional()
      .describe("For add: how many units; negative to go back ('2 weeks before' is -2)"),
    unit: z.enum(["days", "weeks", "months", "years", "business_days"]).optional(),
    weekday: z.enum(WEEKDAY_INPUT).optional().describe("For next_weekday: the day they named"),
    skip_this_week: z
      .boolean()
      .optional()
      .describe(
        "For next_weekday: true when they mean the one after the coming one " +
          "('a week from Friday', or 'next Friday' said on a Monday meaning the following " +
          "week). When it is genuinely unclear, leave it out and say the date back.",
      ),
  }),
  async execute(args, ctx) {
    // Their clock; signed out or the profile unreadable, the server's.
    const owner = sessionOwner(ctx);
    const saved = isToolFailure(owner)
      ? undefined
      : (await readProfile(owner).catch(() => undefined))?.timezone;
    const home = saved && isZone(saved) ? saved : Intl.DateTimeFormat().resolvedOptions().timeZone;
    const zoneOf = (given: string | undefined) => {
      const zone = given?.trim() || home;
      return isZone(zone) ? zone : undefined;
    };
    const dayOf = (given: string | undefined, today: Day) =>
      given === undefined ? today : parseDay(given);

    const now = Date.now();
    const zone = zoneOf(args.zone);
    if (!zone) return toolFailure(`"${args.zone}" is not a time zone; use an IANA name.`);
    const wall = wallClock(now, zone);
    const today = { year: wall.year, month: wall.month, day: wall.day };
    const badDate = (text: string | undefined) =>
      toolFailure(`"${text}" is not a calendar date; use YYYY-MM-DD.`);

    switch (args.operation) {
      case "now":
        return { ...describeMoment(now, zone), yourZone: home };

      case "convert": {
        const from = zoneOf(args.from_zone);
        const to = zoneOf(args.to_zone);
        if (!(from && to)) {
          const bad = !from ? args.from_zone : args.to_zone;
          return toolFailure(`"${bad}" is not a time zone; use an IANA name.`);
        }
        if (!args.time) return toolFailure("Convert needs a time, HH:MM.");
        const [hour, minute] = args.time.split(":").map(Number) as [number, number];
        if (hour > 23 || minute > 59) return toolFailure(`"${args.time}" is not a time of day.`);
        const fromWall = wallClock(now, from);
        const fromToday = { year: fromWall.year, month: fromWall.month, day: fromWall.day };
        const day = dayOf(args.date, fromToday);
        if (!day) return badDate(args.date);
        const at = wallToInstant(day, hour, minute, from);
        const there = describeMoment(at, to);
        const dayShift = epochDay(parseDay(there.date) as Day) - epochDay(day);
        return {
          from: describeMoment(at, from),
          to: there,
          dayShift: dayShift === 0 ? "same day" : dayShift > 0 ? "the next day" : "the day before",
        };
      }

      case "date_info": {
        const day = dayOf(args.date, today);
        if (!day) return badDate(args.date);
        return {
          ...describeDay(day, today),
          isoWeek: isoWeek(day),
          dayOfYear: epochDay(day) - epochDay({ year: day.year, month: 1, day: 1 }) + 1,
          leapYear: isLeapYear(day.year),
        };
      }

      case "add": {
        const day = dayOf(args.date, today);
        if (!day) return badDate(args.date);
        if (args.amount === undefined || !args.unit) {
          return toolFailure("Add needs an amount and a unit.");
        }
        const n = args.amount;
        const result =
          args.unit === "days"
            ? addDays(day, n)
            : args.unit === "weeks"
              ? addDays(day, 7 * n)
              : args.unit === "months"
                ? addMonths(day, n)
                : args.unit === "years"
                  ? addMonths(day, 12 * n)
                  : addBusinessDays(day, n);
        return { from: isoDay(day), ...describeDay(result, today) };
      }

      case "between": {
        const from = dayOf(args.date, today);
        if (!from) return badDate(args.date);
        if (!args.to_date) return toolFailure("Between needs to_date, YYYY-MM-DD.");
        const to = parseDay(args.to_date);
        if (!to) return badDate(args.to_date);
        const days = epochDay(to) - epochDay(from);
        return {
          from: describeDay(from, today),
          to: describeDay(to, today),
          days,
          weeks: { whole: Math.trunc(days / 7), andDays: days % 7 },
          businessDays: businessDaysBetween(from, to),
        };
      }

      default: {
        // next_weekday, the last operation.
        if (!args.weekday) return toolFailure("Next_weekday needs a weekday.");
        const target = WEEKDAY_INPUT.indexOf(args.weekday);
        // Always ahead: "Friday" said on a Friday is a week out, not today.
        const ahead = ((target - weekdayIndex(today) + 7) % 7 || 7) + (args.skip_this_week ? 7 : 0);
        return describeDay(addDays(today, ahead), today);
      }
    }
  },
});
