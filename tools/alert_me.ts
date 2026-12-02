import { clockTime, sessionClientLocation, tool, toolFailure } from "@alexkroman1/aai";
import { isToolFailure } from "@alexkroman1/aai/utils";
import { z } from "zod";
import { addDays, wallClock, zonedInstant } from "../local-time.ts";
import { readProfile, sessionOwner } from "../profile.ts";
import { alert, reminderDueAt, spokenDue } from "../shared.ts";
import { MAX_DAYS } from "../workflows/alert.ts";

// "Tell me if it's going to rain tomorrow." Starts an alert run (workflows/alert.ts):
// checked at a time they chose, each day for a window, said only when it comes true.

export default tool({
  description:
    "Alert them later only IF something turns out true, e.g. 'tell me if it's going to " +
    "rain tomorrow', 'let me know if it gets below freezing this week'. Checked once a day " +
    `at check_at, for days days (at most ${MAX_DAYS}), and said only when it holds, at ` +
    "most three times. For something that should happen regardless, use remind_me instead.",
  inputSchema: z.object({
    condition: z
      .string()
      .trim()
      .min(5)
      .max(300)
      .describe("Exactly what to check, with the day, e.g. 'rain in the forecast for tomorrow'"),
    check_at: clockTime("when to check each day; for 'tomorrow', the evening before, e.g. 19:00"),
    days: z
      .number()
      .int()
      .min(1)
      .max(MAX_DAYS)
      .default(1)
      .describe("How many days to keep checking: 1 for tomorrow, 7 for this week"),
  }),
  async execute({ condition, check_at, days: asked }, ctx) {
    const days = Math.min(Math.max(asked ?? 1, 1), MAX_DAYS);
    const me = sessionOwner(ctx);
    if (isToolFailure(me)) return me;
    const profile = await readProfile(me).catch(() => ({
      timezone: undefined,
      home_address: undefined,
    }));
    const tz = profile.timezone;
    const firstCheckAt = reminderDueAt(new Date(), { at: check_at }, tz);
    if (firstCheckAt === undefined) return toolFailure("Say when to check, like 7 PM.");
    const location = sessionClientLocation(ctx) ?? profile.home_address;
    await ctx.workflows.start(
      alert,
      {
        clientId: me.clientId,
        condition,
        firstCheckAt,
        days,
        ...(location ? { location } : {}),
        ...(tz ? { tz } : {}),
      },
      { key: me.clientId, label: `Alert if ${condition}` },
    );
    const last = zonedInstant(
      { ...addDays(wallClock(new Date(firstCheckAt), tz), days - 1), hour: 0, minute: 0 },
      tz,
    );
    return {
      watching: condition,
      first_check: spokenDue(new Date(), firstCheckAt, tz),
      ...(days > 1 ? { until: spokenDue(new Date(), last, tz).replace(/ at .*$/, "") } : {}),
    };
  },
});
