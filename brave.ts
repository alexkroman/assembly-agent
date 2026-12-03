import { requireEnv, type ToolFailure, toolFailure } from "@alexkroman1/aai";
import type { EnvContext } from "@alexkroman1/aai/step";
import { HttpError, jsonClient } from "@alexkroman1/aai/utils";
import { z } from "zod";

// Brave Search, shared by `tools/search_web.ts` and `tools/search_news.ts` on the one
// BRAVE_API_KEY. It lives beside agent.ts because `tools/` is flat and every file there
// must be a tool (the same reason google.ts does).

/** The API itself, for a caller that handles its own refusals (brave-rich.ts). */
export const brave = jsonClient({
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

/**
 * Brave's per-second cap (1 a second on the free plan) refuses a burst with a 429:
 * search_news's extra searches run in parallel, and a search's rich callback follows it
 * at once. The window is one second, so a refused request waits it out and tries again.
 * Mutable for tests only.
 */
export const braveRetry = { delayMs: 1100, retries: 2 };

/** A Brave GET that waits out the per-second cap; other refusals throw as they came. */
export async function braveGet(
  ctx: EnvContext & { signal?: AbortSignal },
  path: string,
): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await brave(ctx, "GET", path);
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 429) || attempt >= braveRetry.retries)
        throw err;
      // Staggered, so requests refused together don't collide again.
      await new Promise((resolve) => setTimeout(resolve, braveRetry.delayMs * (attempt + 1)));
      ctx.signal?.throwIfAborted();
    }
  }
}

/** A Brave GET, with every refusal answered as a failure the model can say. */
export async function askBrave(
  what: string,
  ctx: EnvContext & { signal?: AbortSignal },
  path: string,
): Promise<unknown | ToolFailure> {
  try {
    return await braveGet(ctx, path);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    if (err.status === 401 || err.status === 403 || err.status === 422)
      return toolFailure(`${what} isn't set up right now (the search key was refused).`);
    if (err.status === 429)
      return toolFailure(`${what} is busy right now. Say so, and offer to try again.`);
    return toolFailure(`${what} failed (HTTP ${err.status}).`);
  }
}
