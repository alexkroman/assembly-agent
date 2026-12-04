import {
  addDays,
  clockTime,
  daysBetween,
  isIsoDate,
  isoDate,
  spokenDate,
  spokenTime,
  tool,
  toolFailure,
} from "@alexkroman1/aai";
import { civilDateIn, clockTimeIn, isTimeZone, zonedInstant } from "@alexkroman1/aai/experimental";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { readProfile, sessionOwner } from "../src/profile.ts";

// Real calendar tooling, so the model never works a date out in its head. Muse's rule
// ("for any task involving dates, I compute with real calendar tooling rather than
// memory… I never guess the day of the week for a given date") and its search tool's
// `datetime` vertical, done in Node's own Intl instead of a web search: the time in
// another city, a time converted between zones, the weekday of a date, a date some days,
// weeks, months or business days away, how long until a date, and the next Friday.
//
// "Today" and an unnamed zone are THEIR clock (the profile's timezone, which follows the
// browser), else the server's. Dates are plain YYYY-MM-DD calendar days (the SDK's
// calendar helpers), so the arithmetic never crosses a daylight-saving change by an hour.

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

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
const ymd = (year: number, month: number, day: number) =>
  `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
const yearOf = (iso: string) => Number(iso.slice(0, 4));

/** 0 is Sunday. */
export const weekdayIndex = (iso: string) => ((daysBetween("1970-01-04", iso) % 7) + 7) % 7;

/** ISO 8601 week number (weeks start Monday; week 1 holds the year's first Thursday). */
export function isoWeek(iso: string): number {
  const thursday = addDays(iso, 3 - ((weekdayIndex(iso) + 6) % 7));
  return Math.floor(daysBetween(ymd(yearOf(thursday), 1, 1), thursday) / 7) + 1;
}

/** Jan 31 plus a month is Feb 28 (or 29): the end of the month, never March. */
export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + n;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const last = Number(
    addDays(ymd(year + Math.floor(month / 12), (month % 12) + 1, 1), -1).slice(8),
  );
  return ymd(year, month, Math.min(d, last));
}

const isWeekend = (iso: string) => weekdayIndex(iso) === 0 || weekdayIndex(iso) === 6;

/** Monday–Friday steps; from a weekend day the first step lands on the next business day. */
export function addBusinessDays(iso: string, n: number): string {
  const step = n < 0 ? -1 : 1;
  let at = iso;
  for (let left = Math.abs(n); left > 0; ) {
    at = addDays(at, step);
    if (!isWeekend(at)) left--;
  }
  return at;
}

/** Weekdays (Mon–Fri) after `from` up to and including `to`; negative when `to` is earlier. */
export function businessDaysBetween(from: string, to: string): number {
  const [a, b, sign] = daysBetween(from, to) >= 0 ? [from, to, 1] : [to, from, -1];
  let count = 0;
  for (let at = addDays(a, 1); daysBetween(at, b) >= 0; at = addDays(at, 1)) {
    if (!isWeekend(at)) count++;
  }
  return sign * count;
}

/** "+05:30", "-08:00", "+00:00": `zone`'s offset from UTC at an instant. */
export function utcOffset(ms: number, zone: string): string {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(ms)
    .find((p) => p.type === "timeZoneName")?.value;
  return !name || name === "GMT" ? "+00:00" : name.slice(3);
}

/** The day as said aloud, with its year: "Thursday, December 3, 2026". */
const spokenDay = (iso: string) => `${spokenDate(iso)}, ${yearOf(iso)}`;

/** Everything worth saying about a day, relative to `today`. */
function describeDay(iso: string, today: string) {
  const fromToday = daysBetween(today, iso);
  return {
    date: iso,
    weekday: WEEKDAY_NAMES[weekdayIndex(iso)],
    spoken: spokenDay(iso),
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
  const date = civilDateIn(ms, zone);
  const time = clockTimeIn(ms, zone);
  return {
    zone,
    date,
    time,
    weekday: WEEKDAY_NAMES[weekdayIndex(date)],
    spoken: `${spokenTime(time)}, ${spokenDay(date)}`,
    utcOffset: utcOffset(ms, zone),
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

// isoDate states YYYY-MM-DD and refuses a day that isn't one (Feb 30) before execute runs.
const dateField = (what: string) => isoDate(`${what}; leave it out for today`).optional();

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
    time: clockTime("for convert, the time of day (3 PM is 15:00)").optional(),
    date: dateField("for convert, date_info, add and between, the (first) date"),
    to_date: isoDate("for between, the second date (required)").optional(),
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
    const home = isTimeZone(saved) ? saved : Intl.DateTimeFormat().resolvedOptions().timeZone;
    const zoneOf = (given: string | undefined) => {
      const zone = given?.trim() || home;
      return isTimeZone(zone) ? zone : undefined;
    };

    const now = Date.now();
    const zone = zoneOf(args.zone);
    if (!zone) return toolFailure(`"${args.zone}" is not a time zone; use an IANA name.`);
    const today = civilDateIn(now, zone);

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
        const day = args.date ?? civilDateIn(now, from);
        const at = zonedInstant(day, args.time, from);
        const there = describeMoment(at, to);
        const dayShift = daysBetween(day, there.date);
        return {
          from: describeMoment(at, from),
          to: there,
          dayShift: dayShift === 0 ? "same day" : dayShift > 0 ? "the next day" : "the day before",
        };
      }

      case "date_info": {
        const day = args.date ?? today;
        const year = yearOf(day);
        return {
          ...describeDay(day, today),
          isoWeek: isoWeek(day),
          dayOfYear: daysBetween(ymd(year, 1, 1), day) + 1,
          leapYear: isIsoDate(ymd(year, 2, 29)),
        };
      }

      case "add": {
        const day = args.date ?? today;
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
        return { from: day, ...describeDay(result, today) };
      }

      case "between": {
        const from = args.date ?? today;
        const to = args.to_date;
        if (!to) return toolFailure("Between needs to_date, YYYY-MM-DD.");
        const days = daysBetween(from, to);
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
