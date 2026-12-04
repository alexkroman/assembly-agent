import { describe, expect, test } from "vitest";
import { worker } from "../../workflows/app-job.ts";
import {
  APP_SKILLS,
  GMAIL,
  GOOGLE_CALENDAR,
  skillsFor,
  skillsPrompt,
} from "../../workflows/app-skills.ts";

// The per-app know-how the appJob worker is given (workflows/app-skills.ts): which tasks
// get which, and that a job only hears about what it may do.

/** Every Composio tool slug a skill names, checked against Composio's catalog when written. */
const KNOWN_SLUGS = new Set([
  "GMAIL_ADD_LABEL_TO_EMAIL",
  "GMAIL_BATCH_MODIFY_MESSAGES",
  "GMAIL_CREATE_EMAIL_DRAFT",
  "GMAIL_FETCH_EMAILS",
  "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID",
  "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
  "GMAIL_FORWARD_MESSAGE",
  "GMAIL_GET_LABEL",
  "GMAIL_MOVE_TO_TRASH",
  "GMAIL_REPLY_TO_THREAD",
  "GMAIL_SEARCH_PEOPLE",
  "GMAIL_SEND_EMAIL",
  "GOOGLECALENDAR_CREATE_EVENT",
  "GOOGLECALENDAR_DELETE_EVENT",
  "GOOGLECALENDAR_EVENTS_INSTANCES",
  "GOOGLECALENDAR_EVENTS_LIST",
  "GOOGLECALENDAR_EVENTS_LIST_ALL_CALENDARS",
  "GOOGLECALENDAR_FIND_EVENT",
  "GOOGLECALENDAR_FIND_FREE_SLOTS",
  "GOOGLECALENDAR_PATCH_EVENT",
]);

const slugsIn = (text: string) => text.match(/\b(?:GMAIL|GOOGLECALENDAR)_[A-Z_]+\b/g) ?? [];

describe("app skills", () => {
  test.each([
    ["summarize my unread emails", [GMAIL]],
    ["tell me when Sam emails", [GMAIL]],
    ["reply to Dana's last message saying yes", [GMAIL]],
    ["what's on my calendar tomorrow", [GOOGLE_CALENDAR]],
    ["when is my next meeting", [GOOGLE_CALENDAR]],
    ["move my dentist appointment to Friday at 3", [GOOGLE_CALENDAR]],
    ["email Sam the agenda for today's meeting", [GMAIL, GOOGLE_CALENDAR]],
    ["add milk to my shopping list in Todoist", []],
  ])("%s", (task, want) => {
    expect(skillsFor(task)).toEqual(want);
  });

  test("names only tools Composio has", () => {
    for (const s of APP_SKILLS) {
      const named = slugsIn([s.read, s.write, s.propose].join("\n"));
      expect(named.length).toBeGreaterThan(0);
      expect(named.filter((n) => !KNOWN_SLUGS.has(n))).toEqual([]);
    }
  });

  test("a confirmed job gets the write rules, an unconfirmed one what to propose", () => {
    const confirmed = skillsPrompt([GMAIL, GOOGLE_CALENDAR], true);
    expect(confirmed).toContain("GMAIL_SEND_EMAIL");
    expect(confirmed).toContain("create_meeting_room is false");
    expect(confirmed).not.toContain("end with what would be sent");

    const unconfirmed = skillsPrompt([GMAIL, GOOGLE_CALENDAR], false);
    expect(unconfirmed).not.toContain("GMAIL_SEND_EMAIL");
    expect(unconfirmed).not.toContain("GOOGLECALENDAR_PATCH_EVENT");
    expect(unconfirmed).toContain("end with what would be sent");
    expect(unconfirmed).toContain("GMAIL_FETCH_EMAILS");
    // The one default that bites: Composio's fetch returns a single email unless told.
    expect(unconfirmed).toMatch(/ALWAYS set `max_results` \(it defaults to 1\)/);

    expect(skillsPrompt([], true)).toBe("");
  });

  test("an unscoped unread count is the Primary tab, not a label's counter", () => {
    // UNREAD and INBOX count archived mail and the Promotions/Social tabs: an "8000
    // unread" no one recognizes. What Gmail shows them is Primary.
    expect(GMAIL.read).toContain("`in:inbox category:primary is:unread`");
    expect(GMAIL.read).toMatch(/means the Primary tab[\s\S]*NOT a label's counter/);
    expect(GMAIL.read).toMatch(/Only when they ask for more than Primary[\s\S]*GMAIL_GET_LABEL/);
  });

  test("the worker carries the skills its task needs, and none it doesn't", () => {
    const mail = worker("kitchen", {}, { task: "how many unread emails do I have" });
    expect(mail.systemPrompt).toContain("## Gmail");
    expect(mail.systemPrompt).not.toContain("## Google Calendar");

    const other = worker("kitchen", {}, { task: "add milk to my Todoist list" });
    expect(other.systemPrompt).not.toContain("# App skills");
  });
});
