// Time in the USER's timezone, not the server's. A deployed server runs in UTC; a person
// in Oregon who says "remind me at five" means 5 PM in Oregon. The page reports its
// browser's zone on load (client.tsx → PUT /api/timezone), saved as the profile's
// `timezone`; everything that turns a wall-clock time into an instant, or an instant
// into words, goes through here with it. No zone saved yet: the server's own.

/** Whether `tz` is an IANA zone this runtime knows ("America/Los_Angeles"). */
export function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export type WallClock = { year: number; month: number; day: number; hour: number; minute: number };

/** The wall clock `at` shows in `tz` (month 1–12). */
export function wallClock(at: Date, tz?: string): WallClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    ...(tz ? { timeZone: tz } : {}),
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return {
    year: n("year"),
    month: n("month"),
    day: n("day"),
    hour: n("hour"),
    minute: n("minute"),
  };
}

/** The instant (epoch ms) a wall-clock time in `tz` names. DST-safe. */
export function zonedInstant(w: WallClock, tz?: string): number {
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  // The zone's offset at that instant, measured by reading the wall clock back.
  let guess = asUtc;
  for (let i = 0; i < 2; i++) {
    const seen = wallClock(new Date(guess), tz);
    const seenUtc = Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute);
    guess += asUtc - seenUtc;
  }
  return guess;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "HH:MM" of `at` in `tz`. */
export function clockIn(at: Date, tz?: string): string {
  const w = wallClock(at, tz);
  return `${pad(w.hour)}:${pad(w.minute)}`;
}

/** "YYYY-MM-DD" of `at` in `tz`. */
export function dayIn(at: Date, tz?: string): string {
  const w = wallClock(at, tz);
  return `${w.year}-${pad(w.month)}-${pad(w.day)}`;
}

/** `at`'s calendar day in `tz`, moved by `days` (month and year roll over). */
export function addDays(w: WallClock, days: number): WallClock {
  const d = new Date(Date.UTC(w.year, w.month - 1, w.day + days));
  return { ...w, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}
