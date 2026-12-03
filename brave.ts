import { requireEnv, type ToolFailure, toolFailure } from "@alexkroman1/aai";
import type { EnvContext } from "@alexkroman1/aai/step";
import { HttpError, jsonClient } from "@alexkroman1/aai/utils";
import { z } from "zod";

// Brave Search, shared by `tools/search_web.ts` and `tools/search_news.ts` on the one
// BRAVE_API_KEY. It lives beside agent.ts because `tools/` is flat and every file there
// must be a tool (the same reason google.ts does).

const brave = jsonClient({
  label: "Brave Search",
  baseUrl: "https://api.search.brave.com/res/v1",
  headers: (env) => ({ "x-subscription-token": requireEnv({ env }, "BRAVE_API_KEY") }),
});

export const FRESHNESS = { day: "pd", week: "pw", month: "pm", year: "py" } as const;

export const freshnessField = z.enum(["day", "week", "month", "year"]).optional();

/** One result as Brave sends it, for web and news alike (news adds `breaking`). */
export const BraveResult = z.object({
  title: z.string(),
  url: z.string(),
  description: z.string().optional(),
  age: z.string().optional(),
  extra_snippets: z.array(z.string()).optional(),
  meta_url: z.object({ hostname: z.string().optional() }).optional(),
  breaking: z.boolean().optional(),
});
export type BraveResult = z.infer<typeof BraveResult>;

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

/** Brave's highlighted, entity-encoded text as plain words. */
export function plain(html: string | undefined, max = 400): string {
  const text = (html ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (whole, name: string) => ENTITIES[name.toLowerCase()] ?? whole)
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The site a result is from, as a person would say it: "portland.gov", not a URL. */
export function siteOf(r: BraveResult): string {
  const host = r.meta_url?.hostname ?? (URL.canParse(r.url) ? new URL(r.url).hostname : r.url);
  return host.replace(/^www\./, "");
}

/** Up to three of a result's extra snippets, as plain text; none when it had none. */
export function moreOf(r: BraveResult): { more?: string[] } {
  const snippets = (r.extra_snippets ?? []).map((s) => plain(s, 300)).filter(Boolean);
  return snippets.length ? { more: snippets.slice(0, 3) } : {};
}

/** A pasted address is a request to open it, not to search for it. */
export const isAddress = (query: string) => /^(https?:\/\/|www\.)\S+$/i.test(query);

/** A Brave GET, with every refusal answered as a failure the model can say. */
export async function askBrave(
  what: string,
  ctx: EnvContext & { signal?: AbortSignal },
  path: string,
): Promise<unknown | ToolFailure> {
  try {
    return await brave(ctx, "GET", path);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    if (err.status === 401 || err.status === 403 || err.status === 422)
      return toolFailure(`${what} isn't set up right now (the search key was refused).`);
    if (err.status === 429)
      return toolFailure(`${what} is busy right now. Say so, and offer to try again.`);
    return toolFailure(`${what} failed (HTTP ${err.status}).`);
  }
}

// ---- Rich results ---------------------------------------------------------------------
//
// Live data Brave's partners supply for a query that has it: sports scores and schedules
// (American football, baseball, basketball, cricket, soccer, ice hockey), stocks,
// currencies, crypto and web3, weather, package tracking, definitions, translation,
// calculator, unit conversion and Unix timestamps. A search with enable_rich_callback
// answers with `rich.hint` ({ vertical, callback_key }) when it has some, and GET
// /web/rich?callback_key= returns it: `results`, each a `subtype` and an object under that
// name. The fields inside differ per vertical and per provider, so they are not modeled
// one by one: the payload is cleaned of what a speaker can't use (images, logos, links,
// styling) and capped, whatever its shape, and the model reads it with a rule for its kind.

export const RichHint = z.object({
  hint: z.object({ vertical: z.string().optional(), callback_key: z.string() }).optional(),
});

const RichResponse = z.object({ results: z.array(z.record(z.string(), z.unknown())) });

/** Keys a speaker never uses: pictures, links, styling and opaque ids. */
const VISUAL =
  /(image|img|logo|icon|thumbnail|favicon|photo|svg|png|url|href|src|link|color|colour|background|css|style|width|height|^id$|_id$|uuid|hash)/i;

const MAX_ITEMS = 12;
const MAX_TEXT = 300;
const MAX_DEPTH = 7;
const MAX_CHARS = 6000;

/** A payload of any shape, without what can't be said, and with every list capped. */
export function compact(value: unknown, items = MAX_ITEMS, depth = 0): unknown {
  if (typeof value === "string") {
    const text = plain(value, MAX_TEXT);
    return text || undefined;
  }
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
    if (VISUAL.test(key)) continue;
    const kept = compact(v, items, depth + 1);
    if (kept !== undefined) out[key] = kept;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `compact`, tightened until it fits a turn: a season's schedule must not flood it. */
export function fitted(value: unknown): unknown {
  for (const items of [MAX_ITEMS, 6, 3, 1]) {
    const out = compact(value, items);
    if (JSON.stringify(out ?? null).length <= MAX_CHARS) return out;
  }
  return undefined;
}

/** How to say each kind of live data, by vertical name (matched loosely: names vary). */
const RULES: [RegExp, string][] = [
  [
    /sport|football|soccer|baseball|basketball|cricket|hockey|nfl|nba|mlb|nhl/i,
    "Sports data: say the score with both teams and whether the game is final, in " +
      "progress (with the period or inning) or upcoming. Call a game live only when its " +
      "status says it is in progress. Give start times in their time zone, converted from " +
      "the zone or offset the data gives.",
  ],
  [
    /stock|equit|market|ticker|currenc|forex|exchange|crypto|coin|web3|token/i,
    "Market data: say the price with its currency and the change, and the time it is as " +
      "of; prices can be delayed, so never call one live unless the data says so. Round to " +
      "what a person would say ('about 182 dollars, up 1.2 percent').",
  ],
  [
    /weather|forecast/i,
    "Weather data: prefer open_meteo for the forecast; use this only for what it adds.",
  ],
  [
    /package|track|shipment|parcel/i,
    "Tracking data: say the latest status, where, and when, and the expected delivery date if given.",
  ],
  [
    /definition|dictionar|translat/i,
    "Language data: say the meaning or translation plainly; spell a word out only if asked.",
  ],
  [
    /calculat|conversion|convert|unit|timestamp|unix/i,
    "A computed answer: say the result; use calculate instead when you need to work with it.",
  ],
];

export function ruleFor(vertical: string): string {
  return (
    RULES.find(([kind]) => kind.test(vertical))?.[1] ??
    "Live data from a partner of the search engine: answer only from its fields."
  );
}

/**
 * The live data behind a search's rich hint, cleaned and with its rule; undefined when
 * there is none or fetching it failed: the web results still answer without it.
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
  if (!parsed.success) return;
  const live = parsed.data.results.flatMap((r) => {
    const kind = typeof r.subtype === "string" ? r.subtype : (hint.vertical ?? "rich");
    const { type: _type, subtype: _subtype, ...rest } = r;
    const data = fitted(kind in rest ? rest[kind] : rest);
    return data === undefined ? [] : [{ kind, data }];
  });
  if (!live.length) return;
  const kinds = [...new Set(live.map((l) => l.kind))];
  return { live, how: kinds.map(ruleFor).join(" ") };
}
