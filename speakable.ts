// Text the speaker will SAY, with its web addresses taken out. A model writing a summary,
// an alert or an app answer slips a link in now and then, and text-to-speech reads it
// out character by character ("h t t p s colon slash slash…"). The system prompt asks the
// live conversation not to; everything a run pushes to the speaker (ctx.sayOnClient) goes
// through this as well, since a prompt is a request and this is a guarantee.

/** `[label](https://…)`: keep the label, which is what a person would say. */
const MARKDOWN_LINK = /\[([^\]]+)\]\((?:https?:\/\/|www\.)[^)\s]*\)/gi;
/** A bare address, without the sentence's own punctuation after it. */
const URL = /<?(?:https?:\/\/|www\.)\S*[^\s.,;:!?)\]>'"]>?/gi;

export function speakable(text: string): string {
  return text
    .replace(MARKDOWN_LINK, "$1")
    .replace(URL, "")
    .replace(/\(\s*\)/g, "") // "(…)" that held only the address
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/:([.!?])/g, "$1") // "Details at: ." once the address is gone
    .trim();
}
