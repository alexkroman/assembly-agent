import { tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { sessionOwner } from "../profile.ts";
import { rest } from "../supabase.ts";
import { searchLines } from "../turns.ts";

// "When did I mention the plumber?", "what was that restaurant you found?" Full-text search
// over THIS user's memory: their notes (supabase/migrations: search_memory) and the lines
// of their conversations themselves (turns.ts, search_turns), for what isn't already in
// the loaded context — the root files and the last two daily notes are; a note keeps
// ~120 words of a conversation, so a name or a time said in it is often only in its lines.

type Hit = { path: string; snippet: string };

/** Words of three or more letters, joined so that any one of them matches. */
export function anyOf(query: string): string {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return [...new Set(words)].slice(0, 12).join(" or ") || query;
}

/** A line as the model reads it: one line, capped. */
const oneLine = (text: string, max = 300) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const who = (role: string) => (role === "user" ? "they said" : "you said");

export default tool({
  description:
    "Search your memory of OLDER conversations when you don't know which day it was: " +
    "something they said (a person, a decision, 'when did I mention the plumber?') or " +
    "something you told them ('what was that restaurant you found?'). Searches the daily " +
    "notes and the conversations' own words. First use what you were given at the start " +
    "(SOUL, USER, MEMORY and recent notes): don't search when it already answers. When " +
    "they name the day, open it with read_memory_file instead. If nothing matches, say " +
    "you don't remember rather than guess.",
  inputSchema: z.object({
    query: z
      .string()
      .trim()
      .min(2)
      .max(200)
      .describe("A few key words, e.g. 'plumber' or 'Sam birthday' or 'restaurant Thai'"),
  }),
  async execute({ query }, ctx) {
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    // ANY of the words, ranked by how many match: "dog name allergy" finds the line about
    // the dog even though it never says "allergy". (websearch syntax: "a or b or c".)
    const q = anyOf(query);
    const [notes, lines] = await Promise.all([
      rest<Hit[]>(me, "/rpc/search_memory", {
        method: "POST",
        body: { p_client_id: me.clientId, p_query: q, p_limit: 5 },
      }),
      // Lines are an addition: their search failing leaves the notes' answer standing.
      searchLines(me, q, 5).catch(() => []),
    ]);
    if (!(notes.length || lines.length)) {
      return toolFailure(
        `Nothing older matches "${query}". That is not the same as not knowing: check the ` +
          "memory files you were given at the start before saying you don't remember.",
      );
    }
    return {
      matches: notes.map((h) => ({
        path: h.path,
        // Markers and highlighting are for the database, not for the model.
        snippet: h.snippet
          .replace(/<\/?b>/g, "")
          .replace(/<!-- \/?session(:[^>]*)? -->/g, "")
          .replace(/\s+/g, " ")
          .trim(),
      })),
      // What was said, by whom and on which day, after the line it answered.
      said: lines.map((l) => ({
        day: l.day.slice(7, 17),
        ...(l.before && l.before_role
          ? { just_before: `${who(l.before_role)}: ${oneLine(l.before, 200)}` }
          : {}),
        line: `${who(l.role)}: ${oneLine(l.text)}`,
      })),
    };
  },
});
