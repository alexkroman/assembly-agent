import { requireEnv, tool, toolFailure } from "@alexkroman1/aai";
import { HttpError, jsonClient } from "@alexkroman1/aai/utils";
import { z } from "zod";

// Web search, on the Brave key, in place of the bare `brave_search` builtin. Its rules for
// WHEN and HOW to search are adapted from the Muse agent's (RomanSlack/
// Meta_Muse_Agent_System_Prompt_Tools: its browser namespace and its "Being grounded",
// "Identifier accuracy" and "Contextual awareness" sections), cut down for a speaker:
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
// page is, news for anything recent, and the query Brave actually ran when it corrected one.

const BRAVE = "https://api.search.brave.com/res/v1";
const MAX_RESULTS = 8;
const FRESHNESS = { day: "pd", week: "pw", month: "pm", year: "py" } as const;

const Result = z.object({
  title: z.string(),
  url: z.string(),
  description: z.string().optional(),
  age: z.string().optional(),
  extra_snippets: z.array(z.string()).optional(),
  meta_url: z.object({ hostname: z.string().optional() }).optional(),
  profile: z.object({ name: z.string().optional() }).optional(),
});

const BraveResponse = z.object({
  query: z.object({ altered: z.string().optional() }).optional(),
  web: z.object({ results: z.array(Result) }).optional(),
  news: z.object({ results: z.array(Result) }).optional(),
});

const brave = jsonClient({
  label: "Brave Search",
  baseUrl: BRAVE,
  headers: (env) => ({ "x-subscription-token": requireEnv({ env }, "BRAVE_API_KEY") }),
});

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
function siteOf(r: z.infer<typeof Result>): string {
  const host = r.meta_url?.hostname ?? (URL.canParse(r.url) ? new URL(r.url).hostname : r.url);
  return host.replace(/^www\./, "");
}

function shape(r: z.infer<typeof Result>) {
  const snippets = (r.extra_snippets ?? []).map((s) => plain(s, 300)).filter(Boolean);
  return {
    title: plain(r.title, 200),
    site: siteOf(r),
    url: r.url,
    ...(r.age ? { age: r.age } : {}),
    snippet: plain(r.description),
    ...(snippets.length ? { more: snippets.slice(0, 3) } : {}),
  };
}

export default tool({
  description:
    "Search the web for a fact you don't already know for sure, or one that changes: " +
    "prices, hours, schedules, scores, news, who holds a job, whether something is " +
    "still true. Search rather than answer from memory then. The query is a question " +
    "or a few key words with their specifics (the town, the model, the year); a link " +
    "or web address is not a query, so to read a page they named or a result gave, use " +
    "visit_webpage with that exact URL. Not for businesses and places near them " +
    "(google_places), the weather (open_meteo), their own email or calendar " +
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
    freshness: z
      .enum(["day", "week", "month", "year"])
      .optional()
      .describe(
        "Only pages from this recent window: 'day' or 'week' for news, scores and anything " +
          "that just happened. Leave it out for facts that don't change.",
      ),
  }),
  // Silence after a question reads as a dropped line; the builtin said this too.
  messages: { delayed: [{ afterMs: 2500, content: "I'm searching the web." }] },
  async execute({ query, freshness }, ctx) {
    // A pasted address is a request to open it, not to search for it (Muse's first rule).
    if (/^(https?:\/\/|www\.)\S+$/i.test(query)) {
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
      result_filter: "web,news",
    });
    if (freshness) params.set("freshness", FRESHNESS[freshness]);

    let body: unknown;
    try {
      body = await brave(ctx, "GET", `/web/search?${params}`);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      if (err.status === 401 || err.status === 403 || err.status === 422)
        return toolFailure("Web search isn't set up right now (the search key was refused).");
      if (err.status === 429)
        return toolFailure("Web search is busy right now. Say so, and offer to try again.");
      return toolFailure(`Web search failed (HTTP ${err.status}).`);
    }

    const parsed = BraveResponse.safeParse(body);
    if (!parsed.success) return toolFailure("Web search answered in a shape it doesn't know.");
    const { web, news, query: ran } = parsed.data;
    const results = (web?.results ?? []).slice(0, MAX_RESULTS).map(shape);
    const headlines = (news?.results ?? []).slice(0, 3).map(shape);

    if (!(results.length || headlines.length)) {
      return toolFailure(
        `Nothing found for "${query}". Try once more with different or fewer words before ` +
          "saying you couldn't find it, and never fill the gap from memory.",
      );
    }
    return {
      ...(ran?.altered && ran.altered !== query ? { searched_for: ran.altered } : {}),
      results,
      ...(headlines.length ? { news: headlines } : {}),
      note:
        "Snippets are excerpts and can be stale or cut off. When none answers it, open the " +
        "most authoritative result with visit_webpage. Not in a result means not confirmed.",
    };
  },
});
