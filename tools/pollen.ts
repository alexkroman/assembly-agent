import { tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { askGoogle, locate, locationField, pollenApi } from "../src/search/google.ts";

// Google's Pollen API, on the `google_places` key (the project needs the Pollen
// API enabled). Open-Meteo has pollen too, but only for Europe.

const IndexInfo = z.object({ value: z.number().optional(), category: z.string().optional() });

const PollenResponse = z.object({
  dailyInfo: z
    .array(
      z.object({
        pollenTypeInfo: z
          .array(
            z.object({
              displayName: z.string(),
              inSeason: z.boolean().optional(),
              indexInfo: IndexInfo.optional(),
              healthRecommendations: z.array(z.string()).optional(),
            }),
          )
          .optional(),
        plantInfo: z
          .array(
            z.object({
              displayName: z.string(),
              inSeason: z.boolean().optional(),
              indexInfo: IndexInfo.optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});

/** A plant's pollen index, 0 when Google gave none. */
const pollenValue = (p: { indexInfo?: { value?: number } | undefined }) => p.indexInfo?.value ?? 0;

export default tool({
  description:
    "Today's pollen levels for grass, tree and weed pollen, and which plants are worst. " +
    "Leave location out when they did not name a place, to use where they are.",
  inputSchema: z.object({ location: locationField }),
  async execute({ location }, ctx) {
    const at = await locate(location, ctx);
    if (isToolFailure(at)) return at;

    const query = new URLSearchParams({
      days: "1",
      plantsDescription: "false",
      "location.latitude": String(at.latitude),
      "location.longitude": String(at.longitude),
    });
    const res = await askGoogle("Pollen lookup", () =>
      pollenApi(ctx, "GET", `/forecast:lookup?${query}`),
    );
    if (isToolFailure(res)) return res;
    const today = PollenResponse.parse(res).dailyInfo?.[0];
    if (!today) return toolFailure("No pollen forecast for that place.");

    return {
      place: at.place,
      types: (today.pollenTypeInfo ?? []).map((t) => ({
        type: t.displayName,
        level: t.indexInfo?.category ?? (t.inSeason === false ? "out of season" : "none"),
      })),
      worstPlants: (today.plantInfo ?? [])
        .filter((p) => pollenValue(p) > 0)
        .sort((a, b) => pollenValue(b) - pollenValue(a))
        .slice(0, 3)
        .map((p) => `${p.displayName} (${p.indexInfo?.category})`),
      tip: today.pollenTypeInfo?.flatMap((t) => t.healthRecommendations ?? [])[0],
    };
  },
});
