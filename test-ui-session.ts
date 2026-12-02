import type { UseInboxOptions, UseInboxResult } from "@alexkroman1/aai-ui";
import { createTestSession } from "@alexkroman1/aai-ui/testing";
import { vi } from "vitest";

// The live session as the orb's hooks see it, for the UI specs (ui-*.test.tsx): the SDK's
// createTestSession, so useSession, useSessionId and useEvent are the REAL hooks reading
// it. Render under `ui.session.wrapper`; move it with `ui.session.update(…)`; read what the
// page called from `called(…)`.
//
// useInbox is the one hook still swapped: the real one dials its own inbox socket, and
// the specs hand notices to the page's callbacks directly. A spec installs it with:
//
//   vi.mock(import("@alexkroman1/aai-ui"), async (original) => ({
//     ...(await original()),
//     ...(await import("./test-ui-session.ts")).inboxHook,
//   }));

function fresh() {
  return {
    /** The session's id as useSessionId() answers it (read through `ui`, so a spec can clear it). */
    sessionId: "sess-1" as string | undefined,
    /** The options the page last handed useInbox. */
    inbox: undefined as UseInboxOptions | undefined,
    stopPlayback: vi.fn<() => void>(),
    session: createTestSession({
      identity: { sessionId: (): string | undefined => ui.sessionId },
    }),
  };
}

/** The session the page reads, and the inbox the page opened. */
export const ui = {
  ...fresh(),
  /** Back to an idle, never-started session with nothing recorded. */
  reset(): void {
    Object.assign(this, fresh());
  },
};

/** How many times the page called `method` on the session. */
export const called = (method: string): number =>
  ui.session.calls.filter((c) => c.method === method).length;

/** The inbox hook, recording what the page hands it. */
export const inboxHook = {
  useInbox(options?: UseInboxOptions): UseInboxResult {
    ui.inbox = options;
    return { connected: true, stopPlayback: () => ui.stopPlayback() };
  },
};
