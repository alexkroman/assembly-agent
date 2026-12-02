import { tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { sessionOwner } from "../profile.ts";
import { rest } from "../supabase.ts";

// "When did I mention the plumber?" A full-text search over THIS user's memory files
// (supabase/migrations: search_memory), for what isn't already in the loaded context —
// the root files and the last two daily notes are; older days are only listed by path.

type Hit = { path: string; snippet: string };

/** Words of three or more letters, joined so that any one of them matches. */
export function anyOf(query: string): string {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return [...new Set(words)].slice(0, 12).join(" or ") || query;
}

export default tool({
  description:
    "Search OLDER daily notes for something from before (a person, a decision, something " +
    "they said) when you don't know which day it was, e.g. 'when did I mention the " +
    "plumber?'. First use what you were given at the start (SOUL, USER, MEMORY and recent " +
    "notes): don't search when it already answers. When they name the day, open it with " +
    "read_memory_file instead. If nothing matches, say you don't remember " +
    "rather than guess; open a whole day with read_memory_file when a snippet isn't enough.",
  inputSchema: z.object({
    query: z
      .string()
      .trim()
      .min(2)
      .max(200)
      .describe("A few key words, e.g. 'plumber' or 'Sam birthday'"),
  }),
  async execute({ query }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    const hits = await rest<Hit[]>(me, "/rpc/search_memory", {
      method: "POST",
      // ANY of the words, ranked by how many match: "dog name allergy" finds the line about
      // the dog even though it never says "allergy". (websearch syntax: "a or b or c".)
      body: { p_client_id: me.clientId, p_query: anyOf(query), p_limit: 5 },
    });
    if (!hits.length) {
      return toolFailure(
        `No older note matches "${query}". That is not the same as not knowing: check the ` +
          "memory files you were given at the start before saying you don't remember.",
      );
    }
    return {
      matches: hits.map((h) => ({
        path: h.path,
        // Markers and highlighting are for the database, not for the model.
        snippet: h.snippet
          .replace(/<\/?b>/g, "")
          .replace(/<!-- \/?session(:[^>]*)? -->/g, "")
          .replace(/\s+/g, " ")
          .trim(),
      })),
    };
  },
});
