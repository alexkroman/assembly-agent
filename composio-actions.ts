// Whether a Composio action only READS, decided from Composio's own catalog rather than
// from its name, so it holds across every app without a list per app. Each catalog entry
// carries MCP-style hints in `tags`: `readOnlyHint` on reads (GOOGLECALENDAR_EVENTS_LIST,
// GMAIL_FETCH_EMAILS, NOTION_SEARCH_NOTION_PAGE…), `destructiveHint` or `updateHint` on
// changes. An unconfirmed app job may call only reads (workflows/app-job.ts readOnly).
//
// Two more refusals, both about sending data OUT rather than changing it — the worker
// reads untrusted email and documents, and an injected instruction could try to carry
// what it read somewhere: an action that takes a URL or endpoint as input (a "read" that
// fetches wherever it is told), and the generic web toolkits (search engines, scrapers,
// browsers), whose queries leave for the open web. Anything the catalog doesn't know, or
// a lookup that fails, is refused: this fails closed.

export type ActionInfo = { tags: readonly string[]; toolkit: string; inputs: readonly string[] };
/** How an action's catalog entry is found; undefined when it has none. */
export type ActionLookup = (slug: string) => Promise<ActionInfo | undefined>;

const CHANGES = new Set(["destructiveHint", "updateHint"]);
/** Tags of toolkits that reach the open web: search, scraping, browsing. */
const WEB_TAGS = new Set(["web", "scraping", "browser", "crawling", "search engine"]);
/** The same, by toolkit, for ones whose tags don't say so. */
const WEB_TOOLKITS = new Set([
  "composio_search",
  "exa",
  "tavily",
  "serpapi",
  "firecrawl",
  "browserless",
  "browserbase",
  "browser_tool",
  "scrapingbee",
  "apify",
  "perplexityai",
  "jina",
]);
/**
 * An input that names where a request goes, matched as a PART of the name
 * (`page_url`, `webhookUrl`, `target_host`, `website`): split on _ and case changes.
 */
const DESTINATION_WORDS = new Set([
  "url",
  "urls",
  "uri",
  "uris",
  "endpoint",
  "webhook",
  "link",
  "links",
  "href",
  "domain",
  "host",
  "hostname",
  "website",
  "site",
  "callback",
  "redirect",
]);
const isDestinationInput = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((w) => DESTINATION_WORDS.has(w));

/** The rule itself, on a catalog entry. */
export function onlyReads(info: ActionInfo | undefined): boolean {
  if (!info) return false;
  const tags = new Set(info.tags.map((t) => t.trim()));
  if (!tags.has("readOnlyHint") || [...CHANGES].some((t) => tags.has(t))) return false;
  if ([...tags].some((t) => WEB_TAGS.has(t.toLowerCase()))) return false;
  if (WEB_TOOLKITS.has(info.toolkit.toLowerCase())) return false;
  return !info.inputs.some(isDestinationInput);
}

/** Whether the action `slug` only reads, by its catalog entry. */
export async function isReadAction(slug: unknown, lookup: ActionLookup): Promise<boolean> {
  if (typeof slug !== "string" || !/^[A-Za-z0-9_]{3,120}$/.test(slug)) return false;
  return onlyReads(await lookup(slug.trim().toUpperCase()).catch(() => undefined));
}

const CATALOG = "https://backend.composio.dev/api/v3/tools/";
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CACHED = 2000;
const cache = new Map<string, { at: number; info: ActionInfo | undefined }>();

/**
 * Composio's catalog, cached per process: one lookup per action per six hours. A failed
 * lookup is not cached (it may be transient) and counts as "not a read".
 */
export function catalogLookup(apiKey: string, fetchImpl: typeof fetch = fetch): ActionLookup {
  return async (slug) => {
    const hit = cache.get(slug);
    if (hit && hit.at + TTL_MS > Date.now()) return hit.info;
    const res = await fetchImpl(`${CATALOG}${encodeURIComponent(slug)}`, {
      headers: { "x-api-key": apiKey },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 404) {
      remember(slug, undefined);
      return;
    }
    if (!res.ok) throw new Error(`Composio catalog ${res.status}`);
    const body = (await res.json()) as {
      tags?: unknown;
      toolkit?: { slug?: unknown };
      input_parameters?: { properties?: Record<string, unknown> };
    };
    const info: ActionInfo = {
      tags: Array.isArray(body.tags)
        ? body.tags.filter((t): t is string => typeof t === "string")
        : [],
      toolkit: typeof body.toolkit?.slug === "string" ? body.toolkit.slug : "",
      // An input the schema declares a URI counts as a destination whatever its name.
      inputs: Object.entries(body.input_parameters?.properties ?? {}).map(([name, schema]) =>
        /^(uri|url|uri-reference|iri)$/i.test(
          String((schema as { format?: unknown })?.format ?? ""),
        )
          ? "url"
          : name,
      ),
    };
    remember(slug, info);
    return info;
  };
}

function remember(slug: string, info: ActionInfo | undefined): void {
  cache.delete(slug);
  cache.set(slug, { at: Date.now(), info });
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
}
