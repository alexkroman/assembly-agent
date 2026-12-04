import { sessionClientTimeZone, type ToolContext, tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { readProfile, sessionOwner } from "#src/profile.ts";
import {
  askBrave,
  BraveResult,
  FRESHNESS,
  freshnessField,
  isAddress,
  moreOf,
  plain,
  siteOf,
} from "#src/search/brave.ts";
import { RichHint, richOf } from "#src/search/brave-rich.ts";

/** A zone Intl knows, or undefined: a client claims its zone, and a bad one would throw. */
function validZone(zone: string | undefined): string | undefined {
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/** Their time zone: the browser's this session, else the one saved on their profile. */
async function zoneOf(ctx: ToolContext): Promise<string | undefined> {
  const claimed = validZone(sessionClientTimeZone(ctx));
  if (claimed) return claimed;
  const me = sessionOwner(ctx);
  if (isToolFailure(me)) return undefined;
  return validZone((await readProfile(me).catch(() => undefined))?.timezone);
}

// Web search, on the Brave key, in place of the bare `brave_search` builtin, with rules
// for WHEN and HOW to search, cut down for a speaker:
//
// - Choose by the outcome they want: a question goes to search, a link to visit_webpage,
//   a place to google_places, their own accounts to app_task. A web address is not a query.
// - Never guess or rebuild a URL; open only one they gave or a result returned.
// - Never call something current, live or open now unless a result says so, with its date.
// - Names, numbers and addresses are copied from the result, never from memory.
// - Say what it couldn't confirm; never say it checked what it didn't.
//
// What the builtin lacked for that: the site each result is from (to say "according to
// the county's site"), extra snippets (so an answer rarely needs a page opened), how old a
// page is, a few headlines when the query is newsworthy, and the query Brave actually ran when it corrected one.

const MAX_RESULTS = 8;

const BraveResponse = z.object({
  query: z.object({ altered: z.string().optional() }).optional(),
  web: z.object({ results: z.array(BraveResult) }).optional(),
  news: z.object({ results: z.array(BraveResult) }).optional(),
  rich: RichHint.optional(),
});

function shape(r: BraveResult) {
  return {
    title: plain(r.title, 200),
    site: siteOf(r),
    url: r.url,
    ...(r.age ? { age: r.age } : {}),
    snippet: plain(r.description),
    ...moreOf(r),
  };
}

export default tool({
  description:
    "Search the web for a fact you don't already know for sure, or one that changes: " +
    "prices, hours, schedules, game scores and standings, stock prices, exchange rates, " +
    "crypto, package tracking, who holds a job, whether something is " +
    "still true. Search rather than answer from memory then. The query is a question " +
    "or a few key words with their specifics (the town, the model, the year); a link " +
    "or web address is not a query, so to read a page they named or a result gave, use " +
    "visit_webpage with that exact URL. Not for businesses and places near them " +
    "(google_places), the news (search_news), the weather (open_meteo), their own email or calendar " +
    "(app_task), or what they said before (search_memory). Answer only from what it " +
    "returns: copy names, numbers and addresses exactly, name the site the answer came " +
    "from, and say the date a result gives when it matters how current it is.",
  inputSchema: z.object({
    query: z
      .string()
      .trim()
      .min(2)
      .max(300)
      .describe(
        "What to find, with every specific they gave, e.g. 'Portland library hours Sunday' " +
          "or 'who won the 2026 World Cup final'. Not a URL.",
      ),
    freshness: freshnessField.describe(
      "Only pages from this recent window: 'day' or 'week' for news, scores and anything " +
        "that just happened. Leave it out for facts that don't change.",
    ),
  }),
  // Silence after a question reads as a dropped line; the builtin said this too.
  messages: { delayed: [{ afterMs: 2500, content: "I'm searching the web." }] },
  async execute({ query, freshness }, ctx) {
    if (isAddress(query)) {
      return toolFailure(
        "That's a web address, not a search. Open it with visit_webpage if they gave it, " +
          "or search for what they want to know from it.",
      );
    }
    const params = new URLSearchParams({
      q: query,
      count: String(MAX_RESULTS),
      extra_snippets: "true",
      text_decorations: "false",
      safesearch: "moderate",
      // Rich: live scores, prices, rates, tracking and the like, when the query has them.
      result_filter: "web,news,rich",
      enable_rich_callback: "true",
    });
    if (freshness) params.set("freshness", FRESHNESS[freshness]);

    const body = await askBrave("Web search", ctx, `/web/search?${params}`);
    if (isToolFailure(body)) return body;

    const parsed = BraveResponse.safeParse(body);
    if (!parsed.success) return toolFailure("Web search answered in a shape it doesn't know.");
    const { web, news, rich, query: ran } = parsed.data;
    const results = (web?.results ?? []).slice(0, MAX_RESULTS).map(shape);
    const headlines = (news?.results ?? []).slice(0, 3).map(shape);

    // Fetched only when Brave says it has some: one more call, worth it for a live score.
    // Its times come back in their zone, so nothing is left for the model to convert.
    const live = rich?.hint ? await richOf(ctx, rich.hint, await zoneOf(ctx)) : undefined;

    if (!(results.length || headlines.length || live)) {
      return toolFailure(
        `Nothing found for "${query}". Try once more with different or fewer words before ` +
          "saying you couldn't find it, and never fill the gap from memory.",
      );
    }
    return {
      ...(ran?.altered && ran.altered !== query ? { searched_for: ran.altered } : {}),
      // First, because when it is there it IS the answer: a score beats a page about one.
      ...(live ?? {}),
      results,
      ...(headlines.length ? { news: headlines } : {}),
      note:
        "Snippets are excerpts and can be stale or cut off. When none answers it, open the " +
        "most authoritative result with visit_webpage. Not in a result means not confirmed.",
    };
  },
});
