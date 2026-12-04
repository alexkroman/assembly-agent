import { expect, test } from "vitest";
import { indexLine, routinePath } from "./routines.ts";

// routines.ts: a routine's one index line in every prompt, and the file name a model's
// name for one becomes. The index line must never open a prompt section or run long, and
// a name with nothing usable in it is no file at all.

test("the index line is the heading and the When line, without Markdown", () => {
  const content =
    "# Booking a *restaurant*\nWhen: they ask to [book] a table\n\n1. Ask for a booth.";
  expect(indexLine({ path: "routines/booking.md", content })).toBe(
    "- routines/booking.md: Booking a restaurant (they ask to book a table)",
  );
});

test("a routine with no heading is named by its file, and no When line adds nothing", () => {
  expect(indexLine({ path: "routines/morning-run.md", content: "1. Stretch." })).toBe(
    "- routines/morning-run.md: morning-run",
  );
  expect(indexLine({ path: "routines/x.md", content: "# \nwhen:   " })).toBe("- routines/x.md: x");
});

test("a long heading or When line is cut, so the index stays short", () => {
  const line = indexLine({
    path: "routines/long.md",
    content: `# ${"word ".repeat(40)}\nWHEN: ${"often ".repeat(40)}`,
  });
  const [, name = "", when = ""] = line.match(/: (.*) \((.*)\)$/) ?? [];
  expect(name).toHaveLength(81);
  expect(name.endsWith("…")).toBe(true);
  expect(when).toHaveLength(81);
});

test("a name becomes a short slug path; one with nothing usable is none", () => {
  expect(routinePath("Booking a Restaurant!")).toBe("routines/booking-a-restaurant.md");
  expect(routinePath("routines/Booking.md")).toBe("routines/booking.md");
  expect(routinePath(`${"a".repeat(39)} b`)).toBe(`routines/${"a".repeat(39)}.md`);
  expect(routinePath("!!! ???")).toBeUndefined();
  expect(routinePath("")).toBeUndefined();
});
