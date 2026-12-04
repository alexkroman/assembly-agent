import { TEXTBELT_MAX_MESSAGE_CHARS } from "@alexkroman1/aai/channels";

// What a text looks like before it goes to Textbelt (profile.ts `sendText`).
//
// A text is sent in one of two encodings. GSM-7, the SMS alphabet, fits about 153
// characters in each part of a long text. One character outside it — a curly apostrophe
// a model wrote, an em dash, an emoji — switches the WHOLE text to Unicode, which fits
// about 67, so the same text takes more than twice the parts. Textbelt refuses a long
// Unicode text outright, with its generic "Invalid phone number or bad request": an
// 826-character research report with one ’ in it was refused in prod, and the same text
// with a ' was sent.
//
// So the typographic characters models write are swapped for their plain forms first,
// and a text that still needs Unicode (an emoji, a name with an accent) is cut short
// enough to be accepted. The cut happens here, with an ASCII "...", so the SDK's own cap
// (TEXTBELT_MAX_MESSAGE_CHARS, which ends in "…") never adds a Unicode character back.

/**
 * Longest text that still needs Unicode: 7 parts of 67. A 470-character Unicode report
 * (8 parts) was sent and an 826-character one (13) refused; Textbelt's exact limit isn't
 * documented, so this stays under the length known to work.
 */
export const MAX_UNICODE_SMS_CHARS = 450;

/**
 * Typographic characters, by code point, and their plain forms (all in GSM-7). Code
 * points rather than the characters themselves: half of them are invisible.
 */
const TYPOGRAPHY: readonly [readonly number[], string][] = [
  // Single quotes and apostrophes, prime, acute accent, backtick.
  [[0x20_18, 0x20_19, 0x20_1a, 0x20_1b, 0x20_32, 0x00_b4, 0x00_60], "'"],
  // Double quotes, double prime, guillemets.
  [[0x20_1c, 0x20_1d, 0x20_1e, 0x20_1f, 0x20_33, 0x00_ab, 0x00_bb], '"'],
  // Hyphens, en and em dashes, horizontal bar, minus sign.
  [[0x20_10, 0x20_11, 0x20_12, 0x20_13, 0x20_14, 0x20_15, 0x22_12], "-"],
  [[0x20_26], "..."],
  // Bullets and middle dot.
  [[0x20_22, 0x00_b7, 0x25_cf, 0x25_aa], "-"],
  [[0x21_92], "->"],
  [[0x21_90], "<-"],
  // No-break, en, em, thin and narrow no-break spaces.
  [[0x00_a0, 0x20_02, 0x20_03, 0x20_09, 0x20_2f], " "],
  // Zero-width space, non-joiner, joiner, word joiner, byte-order mark.
  [[0x20_0b, 0x20_0c, 0x20_0d, 0x20_60, 0xfe_ff], ""],
];

const PLAIN = new Map(
  TYPOGRAPHY.flatMap(([codes, plain]) =>
    codes.map((code) => [String.fromCodePoint(code), plain] as const),
  ),
);

/** `text` with typographic quotes, dashes, ellipses, bullets and spaces made plain. */
export function plainPunctuation(text: string): string {
  return Array.from(text, (ch) => PLAIN.get(ch) ?? ch).join("");
}

/** The GSM-7 alphabet, basic set and extension table (03.38), by code point. */
const GSM_7 = new Set(
  [
    // Basic set, in table order, minus the ASCII range added below.
    0x40, 0xa3, 0x24, 0xa5, 0xe8, 0xe9, 0xf9, 0xec, 0xf2, 0xc7, 0x0a, 0xd8, 0xf8, 0x0d, 0xc5, 0xe5,
    0x3_94, 0x5f, 0x3_a6, 0x3_93, 0x3_9b, 0x3_a9, 0x3_a0, 0x3_a8, 0x3_a3, 0x3_98, 0x3_9e, 0xc6,
    0xe6, 0xdf, 0xc9, 0xa4, 0xa1, 0xc4, 0xd6, 0xd1, 0xdc, 0xa7, 0xbf, 0xe4, 0xf6, 0xf1, 0xfc, 0xe0,
    // Extension table: form feed, ^ { } \ [ ~ ] | and the euro sign.
    0x0c, 0x5e, 0x7b, 0x7d, 0x5c, 0x5b, 0x7e, 0x5d, 0x7c, 0x20_ac,
  ].map((code) => String.fromCodePoint(code)),
);

/** Whether `ch` is in GSM-7: the printable ASCII it shares, or the rest of its table. */
const inGsm7 = (ch: string) => /^[ !"#%&'()*+,\-./0-9:;<=>?A-Za-z]$/.test(ch) || GSM_7.has(ch);

/** Whether every character of `text` is in GSM-7, so it is sent in the cheap encoding. */
export function isGsm7(text: string): boolean {
  for (const ch of text) if (!inGsm7(ch)) return false;
  return true;
}

/** `text` cut to `max` characters at a word, ending in an ASCII "...". */
export function cutAt(text: string, max: number): string {
  if (text.length <= max) return text;
  const room = text.slice(0, max - 3);
  const space = room.lastIndexOf(" ");
  return `${(space > max / 2 ? room.slice(0, space) : room).trimEnd()}...`;
}

/** The text as it is sent: plain punctuation, and short enough for its encoding. */
export function smsBody(text: string): string {
  const plain = plainPunctuation(text);
  return cutAt(plain, isGsm7(plain) ? TEXTBELT_MAX_MESSAGE_CHARS : MAX_UNICODE_SMS_CHARS);
}
