import { describe, expect, test } from "vitest";
import { speakable } from "./speakable.ts";

describe("speakable", () => {
  test("drops a bare address and keeps the sentence's punctuation", () => {
    expect(speakable("Tickets go on sale Friday at https://example.com/tickets.")).toBe(
      "Tickets go on sale Friday at.",
    );
    expect(speakable("See www.example.org, then call them.")).toBe("See, then call them.");
  });

  test("keeps a markdown link's label", () => {
    expect(speakable("The [city's site](https://nyc.gov/parking) says no.")).toBe(
      "The city's site says no.",
    );
  });

  test("drops parentheses and a trailing colon left empty", () => {
    expect(speakable("It's open late (https://a.co/x) tonight.")).toBe("It's open late tonight.");
    expect(speakable("Details here: https://a.co/x.")).toBe("Details here.");
    expect(speakable("Source: <https://a.co/x>")).toBe("Source:");
  });

  test("leaves text with no address alone", () => {
    const plain = "It's 72 degrees in Boston, 3:30 PM, $4.50 — e.g. fine.";
    expect(speakable(plain)).toBe(plain);
  });

  test("an address and nothing else says nothing", () => {
    expect(speakable("  https://example.com  ")).toBe("");
  });
});
