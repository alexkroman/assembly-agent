import type { EnvContext } from "@alexkroman1/aai/step";
import { HttpError } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { brave, plain } from "./brave.ts";

// Brave's rich results: live data its partners supply when a query has some. A web search
// made with enable_rich_callback answers with `rich.hint` ({ vertical, callback_key }),
// and GET /web/rich?callback_key= returns `results`, each with a `subtype` and its data in
// the field of that name, except `stocks` (in `stock`) and `sports` (in `american_football`,
// `football`, `baseball`, `basketball`, `ice_hockey` or `cricket`). See Brave's API
// reference, Web Search › Rich search.
//
// What a speaker needs from it is a little of it, said right: so the data is read from its
// field, its Unix times become dates, a game's status code becomes words, charts and
// lineups and pictures go, every list is capped to fit a turn, and the provider is kept
// to credit. Each vertical comes with a rule for saying it, including what it does NOT
// say: package tracking names the courier but has no delivery status, and a unit
// conversion names the units but leaves the arithmetic to calculate.

export const RichHint = z.object({
  hint: z.object({ vertical: z.string().optional(), callback_key: z.string() }).optional(),
});

const RichResponse = z.object({
  results: z.array(z.record(z.string(), z.unknown())).default([]),
  response_callback_info: z.object({ callback_status: z.string().optional() }).optional(),
});

const SPORTS = ["american_football", "football", "baseball", "basketball", "ice_hockey", "cricket"];

/** Keys a speaker never uses: pictures, links, styling and opaque ids. */
const VISUAL =
  /(image|img|logo|icon|thumbnail|favicon|photo|svg|png|url|href|src|link|color|colour|background|css|style|width|height|^id$|_id$|uuid|hash)/i;

/** Charts, full catalogs, lineups and debug: long, and nothing a person asks a speaker for. */
const BULK = new Set([
  "timeseries",
  "ts_price",
  "ts_market_cap",
  "ts_volume",
  "ts_exchange_rate",
  "top100_crypto",
  "vs_currencies",
  "supported_currencies",
  "hours3",
  "game_times",
  "lineups",
  "statistics",
  "video",
  "bo_debug",
  "calendar",
  "coords",
  "population",
  "audio_available",
  "attribution_url",
]);

/** Fields that are Unix times (seconds; milliseconds when that large). */
const TIMES = new Set([
  "start_time",
  "game_time",
  "ts",
  "timestamp",
  "latest_update",
  "sunrise",
  "sunset",
  "moonrise",
  "moonset",
  "ts_start",
  "ts_end",
  "publish_time",
  "input_ts",
]);

/** A Unix time as an ISO date in UTC, which the model turns into their time zone. */
export function isoOf(unix: number): string {
  return new Date(unix > 1e12 ? unix : unix * 1000).toISOString().replace(".000Z", "Z");
}

// A game's status code (the sports providers' short codes) as words, and which way it
// stands: a game is said to be live only when its code says it is being played.
const FINAL: Record<string, string> = {
  FT: "final",
  AET: "final, after extra time",
  AOT: "final, after overtime",
  AP: "final, after a shootout",
  PEN: "final, after penalties",
  AW: "awarded",
  FFA: "forfeit",
  FFH: "forfeit",
  FFB: "forfeit",
};
const STOPPED: Record<string, string> = {
  PST: "postponed",
  POST: "postponed",
  CANC: "cancelled",
  SUSP: "suspended",
  INT: "interrupted",
  INTR: "interrupted",
  ABD: "abandoned",
  ABN: "abandoned",
  DEL: "delayed",
};
const UPCOMING: Record<string, string> = { NS: "not started", TBD: "time to be decided" };
const ORDINAL = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
];
const PLAYING: Record<string, string> = {
  LIVE: "in progress",
  HT: "halftime",
  "1H": "first half",
  "2H": "second half",
  ET: "extra time",
  BT: "a break",
  BRK: "a break",
  P: "a penalty shootout",
  PT: "a shootout",
  OT: "overtime",
  STM: "stumps (play over for the day)",
};

/** `{ code }` as `{ code, state, stage? }`; a code it doesn't know is left as it came. */
export function statusOf(code: string): Record<string, string> {
  const at = (n: string | undefined) => ORDINAL[Number(n) - 1];
  const quarter = /^Q([1-4])$/.exec(code)?.[1];
  const period = /^P([1-3])$/.exec(code)?.[1];
  const inning = /^IN([1-9])$/.exec(code)?.[1];
  const stage =
    PLAYING[code] ??
    (quarter && `the ${at(quarter)} quarter`) ??
    (period && `the ${at(period)} period`) ??
    (inning && `the ${at(inning)} inning`);
  if (stage) return { code, state: "in progress", stage };
  const word = FINAL[code] ?? STOPPED[code] ?? UPCOMING[code];
  return word ? { code, state: word } : { code };
}

const MAX_ITEMS = 12;
const MAX_TEXT = 300;
const MAX_DEPTH = 10;
const MAX_CHARS = 6000;

/** Rich data of any shape, readable and without what can't be said, every list capped. */
export function compact(value: unknown, items = MAX_ITEMS, depth = 0): unknown {
  if (typeof value === "string") return plain(value, MAX_TEXT) || undefined;
  if (typeof value !== "object" || value === null) return value ?? undefined;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const kept = value
      .slice(0, items)
      .map((v) => compact(v, items, depth + 1))
      .filter((v) => v !== undefined);
    return kept.length ? kept : undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (VISUAL.test(key) || BULK.has(key)) continue;
    // A time of 0 is a missing one, not 1970.
    if (TIMES.has(key) && typeof v === "number") {
      if (v > 0) out[key] = isoOf(v);
      continue;
    }
    if (
      key === "status" &&
      typeof v === "object" &&
      v &&
      "code" in v &&
      typeof v.code === "string"
    ) {
      out[key] = { ...(compact(v, items, depth + 1) as object), ...statusOf(v.code) };
      continue;
    }
    const kept = compact(v, items, depth + 1);
    if (kept !== undefined) out[key] = kept;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `compact`, tightened until it fits a turn: a whole league's games must not flood it. */
export function fitted(value: unknown): unknown {
  for (const items of [MAX_ITEMS, 6, 3, 1]) {
    const out = compact(value, items);
    if (JSON.stringify(out ?? null).length <= MAX_CHARS) return out;
  }
  return undefined;
}

const SPORTS_RULE =
  "Sports: say the score with both teams, and the game's state from status (final, in " +
  "progress with its stage, not started, postponed). Call a game live only when its state " +
  "is in progress. Times are UTC: say them in their time zone. For standings, say the " +
  "team's place and record, not the whole table.";

/** How to say each vertical: what it holds, and what it does not. */
const RULES: Record<string, string> = {
  sports: SPORTS_RULE,
  formula1:
    "Formula 1: the next or last race with its date and status, or the top of the " +
    "standings. Times are UTC: say them in their time zone.",
  stocks:
    "Stock quote: say latest_price with its currency and the change in percent, and the " +
    "time it is as of (latest_update, UTC, said in their time zone). It may be delayed: " +
    "never call it live.",
  cryptocurrency:
    "Crypto quote: say current_price in vs_currency and the 24-hour change in percent, as " +
    "of last_updated. Round to what a person would say.",
  currency:
    "Exchange rate: say the converted amount (conversion.result) and the rate, as of its " +
    "date. Rates move; never call it live.",
  weather:
    "Weather: its temperatures carry no unit, so take forecasts and temperatures from " +
    "open_meteo; from this, say only any alerts it lists, with their times.",
  packagetracker:
    "Package tracking: this only recognizes the tracking number's courier and service; it " +
    "has NO delivery status. Say which courier it is, and that you can't see where the " +
    "package is.",
  definitions:
    "Dictionary: say the meaning for the part of speech they need, and name the dictionary " +
    "(source_dict) it came from.",
  calculator: "Calculator: say the answer; use calculate instead if you need to work with it.",
  unitconversion:
    "Unit conversion: this names the amount and the units but not the result; work it out " +
    "with calculate before saying it.",
  unixtimestamp:
    "Timestamp: input_ts has already been turned into a UTC date; say it in their time zone.",
};

export function ruleFor(vertical: string): string {
  return (
    RULES[SPORTS.includes(vertical) ? "sports" : vertical] ??
    "Live data from a partner of the search engine: answer only from its fields."
  );
}

/** A result's vertical and its data, from the field the reference puts it in. */
function dataOf(r: Record<string, unknown>, fallback: string | undefined) {
  const subtype = typeof r.subtype === "string" ? r.subtype : fallback;
  if (subtype === "stocks") return { kind: "stocks", data: r.stock };
  if (subtype === "sports" || !subtype) {
    const sport = SPORTS.find((s) => r[s] !== undefined);
    if (sport) return { kind: sport, data: r[sport] };
  }
  return { kind: subtype ?? "rich", data: subtype ? r[subtype] : undefined };
}

const Provider = z.object({ name: z.string() });

/**
 * The live data behind a search's rich hint, readable, with its rule and who to credit;
 * undefined when there is none or getting it failed: the web results answer without it.
 */
export async function richOf(
  ctx: EnvContext & { signal?: AbortSignal },
  hint: z.infer<typeof RichHint>["hint"],
) {
  if (!hint) return;
  const params = new URLSearchParams({ callback_key: hint.callback_key });
  let body: unknown;
  try {
    body = await brave(ctx, "GET", `/web/rich?${params}`);
  } catch (err) {
    if (err instanceof HttpError) return;
    throw err;
  }
  const parsed = RichResponse.safeParse(body);
  if (!parsed.success || parsed.data.response_callback_info?.callback_status === "failure") return;
  const live = parsed.data.results.flatMap((r) => {
    const { kind, data } = dataOf(r, hint.vertical);
    const readable = fitted(data);
    if (readable === undefined) return [];
    const from = Provider.safeParse(r.provider);
    return [{ kind, ...(from.success ? { source: from.data.name } : {}), data: readable }];
  });
  if (!live.length) return;
  const kinds = [...new Set(live.map((l) => l.kind))];
  return { live, how: kinds.map(ruleFor).join(" ") };
}
