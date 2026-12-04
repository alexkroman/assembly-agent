import { tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import {
  askBrave,
  BraveResult,
  FRESHNESS,
  freshnessField,
  isAddress,
  moreOf,
  plain,
  siteOf,
} from "../src/search/brave.ts";

// The news, from Brave's News API on the search key. A news question gets news-specific
// handling rather than a plain web search: recency is a filter and never words in the
// query ("latest", "today" become `freshness`), up to two extra searches cover another
// angle or another language, and "what's the news?" with no topic is the day's top
// headlines plus what they follow, read from their memory (prompted).
//
// For a speaker: each story names its outlet and how old it is, so it can be said as
// "Reuters reported two hours ago…", and a story still breaking is marked as one.

const MAX_STORIES = 8;

const NewsResponse = z.object({
  query: z.object({ altered: z.string().optional() }).optional(),
  results: z.array(BraveResult).optional(),
});

// Time words go to freshness, not the query.
// Brave matches them as words, which finds stories ABOUT "the latest", not recent ones.
const RELATIVE =
  /\b(latest|newest|recent|current|breaking|today'?s?|tonight|yesterday|this (morning|week|month)|right now|headlines?|news|updates?)\b/gi;

/** The query without its time words, and whether they asked for very recent news. */
export function topicOf(query: string | undefined): { topic: string; recent: boolean } {
  const text = query ?? "";
  const recent = /\b(breaking|today'?s?|tonight|this morning|right now)\b/i.test(text);
  const topic = text
    .replace(RELATIVE, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s:,.;!-]+|[\s:,.;!-]+$/g, "");
  return { topic, recent };
}

function story(r: BraveResult) {
  return {
    headline: plain(r.title, 200),
    source: siteOf(r),
    url: r.url,
    ...(r.age ? { age: r.age } : {}),
    ...(r.breaking ? { breaking: true } : {}),
    summary: plain(r.description),
    ...moreOf(r),
  };
}

export default tool({
  description:
    "Get the news: top headlines, or what's happening with a topic, person, team, " +
    "company or place. Use this, not search_web, for anything in the news or that just " +
    "happened. Not for a game's score or result, a stock or crypto price, or an exchange " +
    "rate: search_web has those live. With no topic it returns the top headlines; for " +
    "'what's the news?' also " +
    "pass, in also, one or two things they follow from their memory files. Answer from " +
    "the stories it returns: say who reported each and how long ago, attribute claims " +
    "to the outlet rather than stating them as settled, and say when a story is still " +
    "breaking.",
  inputSchema: z.object({
    topic: z
      .string()
      .trim()
      .max(200)
      .optional()
      .describe(
        "What the news is about, in a few words: 'Portland Trail Blazers', 'mortgage " +
          "rates', 'Japan earthquake'. No time words like 'latest' or 'today' (set " +
          "freshness instead). Omit it entirely for the top headlines: never 'top headlines', " +
          "'headlines', 'news' or 'today' as the topic.",
      ),
    also: z
      .array(z.string().trim().min(2).max(200))
      .max(2)
      .optional()
      .describe(
        "Up to two more searches run alongside: another angle of the same story, the " +
          "topic in its local language, or for a general 'what's the news', topics they " +
          "follow: when their memory files name a team, place or subject they follow, a " +
          "general 'what's the news' ALWAYS puts one or two of them here. Not a rewording " +
          "of topic.",
      ),
    freshness: freshnessField.describe(
      "Only stories from this window. Set it when they say when ('today', 'this week'); " +
        "leave it out otherwise, and stories still come newest-first.",
    ),
    country: z
      .string()
      .regex(/^[A-Za-z]{2}$/)
      .optional()
      .describe("Two-letter country code, only when they ask about another country's news"),
  }),
  messages: { delayed: [{ afterMs: 2500, content: "Checking the news." }] },
  async execute({ topic: asked, also = [], freshness, country }, ctx) {
    if (asked && isAddress(asked)) {
      return toolFailure(
        "That's a web address, not a news topic. Open it with visit_webpage if they gave it.",
      );
    }
    const { topic, recent } = topicOf(asked);
    // "What's the news?" asks for the top stories; Brave needs words for that.
    const queries = [topic || "top headlines", ...also.map((q) => topicOf(q).topic)].filter(
      (q, i, all) => q && all.indexOf(q) === i,
    );
    // "Today's", "breaking": the day's stories even when the model left freshness out.
    const window = freshness ?? (recent || !topic ? "day" : undefined);

    const answers = await Promise.all(
      queries.map((q) => {
        const params = new URLSearchParams({
          q,
          count: String(MAX_STORIES),
          extra_snippets: "true",
          safesearch: "moderate",
          spellcheck: "true",
        });
        if (window) params.set("freshness", FRESHNESS[window]);
        if (country) params.set("country", country.toUpperCase());
        return askBrave("The news search", ctx, `/news/search?${params}`);
      }),
    );
    // The main search failing is the answer; an extra one failing only loses its stories.
    const [main, ...extra] = answers;
    if (isToolFailure(main)) return main;

    const seen = new Set<string>();
    const sections = [main, ...extra].flatMap((body, i) => {
      const parsed = NewsResponse.safeParse(body);
      if (!parsed.success) return [];
      const stories = (parsed.data.results ?? [])
        .filter((r) => {
          if (seen.has(r.url)) return false;
          seen.add(r.url);
          return true;
        })
        // The main topic gets the room; each extra angle its top three.
        .slice(0, i === 0 ? MAX_STORIES : 3)
        .map(story);
      const altered = parsed.data.query?.altered;
      return stories.length ? [{ about: altered ?? String(queries[i]), stories }] : [];
    });

    if (!sections.length) {
      return toolFailure(
        `No news found for "${queries.join('", "')}"${window ? ` from the past ${window}` : ""}. ` +
          "Try a wider window or fewer words once before saying there's nothing, and never " +
          "fill the gap from memory: what you remember is not news.",
      );
    }
    return {
      ...(window ? { window: `past ${window}` } : {}),
      sections,
      note:
        "Lead with the two or three biggest stories, one sentence each, naming the outlet " +
        "and how long ago. Offer more rather than reading them all. Never say a story is " +
        "newer than its age, or confirmed when it's only reported.",
    };
  },
});
