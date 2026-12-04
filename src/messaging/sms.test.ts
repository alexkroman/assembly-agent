import { TEXTBELT_MAX_MESSAGE_CHARS } from "@alexkroman1/aai/channels";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { describe, expect, test } from "vitest";
import { sendText } from "#src/profile.ts";
import { cutAt, isGsm7, MAX_UNICODE_SMS_CHARS, plainPunctuation, smsBody } from "./sms.ts";

// Texts go out in the cheap SMS alphabet when they can, and short enough when they can't:
// Textbelt refused an 826-character report for one curly apostrophe (sms.ts).

/** The research report Textbelt refused in prod, as it reached Textbelt. */
const REFUSED =
  "Research: Summarize the latest arXiv papers on speech AI\n\n" +
  "I can’t provide a verified, up-to-date overview of the newest speech-AI papers. ".repeat(9) +
  "Spark-TTS reports zero-shot voice cloning on VoiceBank+DEMAND [2].";

describe("smsBody", () => {
  test("the refused report goes out whole, in GSM-7", () => {
    expect(REFUSED.length).toBeGreaterThan(MAX_UNICODE_SMS_CHARS);
    expect(isGsm7(REFUSED)).toBe(false);
    const body = smsBody(REFUSED);
    expect(isGsm7(body)).toBe(true);
    expect(body).toBe(REFUSED.replaceAll("’", "'"));
  });

  test("makes the typography models write plain", () => {
    // By code point: the spaces and the zero-width one are invisible in source.
    const [nbsp, zwsp, lsquo, rsquo] = [0xa0, 0x20_0b, 0x20_18, 0x20_19].map((c) =>
      String.fromCodePoint(c),
    );
    const fancy = `“Hi” — it${rsquo}s 3–4 pm… • next → done${nbsp}now${zwsp}${lsquo}ok${rsquo}`;
    expect(plainPunctuation(fancy)).toBe("\"Hi\" - it's 3-4 pm... - next -> done now'ok'");
    expect(isGsm7(plainPunctuation(fancy))).toBe(true);
  });

  test("keeps what GSM-7 has, accents and the extension table included", () => {
    const text = "Café £5 at 10:00 [ok] {x} ~ é ñ ü €";
    expect(isGsm7(text)).toBe(true);
    expect(smsBody(text)).toBe(text);
  });

  test("a text that still needs Unicode is cut to a length Textbelt accepts", () => {
    const text = `Dinner at Zoë's 🍝 ${"and then a long walk by the river ".repeat(30)}`;
    const body = smsBody(text);
    expect(body.length).toBeLessThanOrEqual(MAX_UNICODE_SMS_CHARS);
    // Cut at a word: never mid-word, and the ellipsis is ASCII.
    expect(body).toMatch(/^Dinner at Zoë's 🍝 .*[a-z]\.\.\.$/s);
    expect(text.startsWith(body.slice(0, -3))).toBe(true);
  });

  test("a long GSM-7 text is cut before the SDK's cap, with an ASCII ellipsis", () => {
    const body = smsBody("word ".repeat(400));
    expect(body.length).toBeLessThanOrEqual(TEXTBELT_MAX_MESSAGE_CHARS);
    expect(body.endsWith("word...")).toBe(true);
    expect(isGsm7(body)).toBe(true);
  });

  test("cutAt leaves a short text alone and cuts a spaceless one mid-word", () => {
    expect(cutAt("short", 10)).toBe("short");
    expect(cutAt("x".repeat(20), 10)).toBe("xxxxxxx...");
  });
});

test("sendText sends the plain body", async () => {
  const net = installStubFetchRoutes({
    "https://textbelt.com/text": { body: { success: true, textId: "t1" } },
  });
  await sendText({ env: { TEXTBELT_KEY: "tb-test" } }, "+15035550100", "It’s here — finally");
  const [sent] = net.to("https://textbelt.com/text");
  expect(JSON.parse(String(sent?.body))).toMatchObject({ message: "It's here - finally" });
});
