import type {
  Session,
  SessionSnapshot,
  UseInboxOptions,
  UseInboxResult,
} from "@alexkroman1/aai-ui";
import { useSyncExternalStore } from "react";
import { vi } from "vitest";

// The live session as the orb's hooks see it, for the UI specs (ui-*.test.tsx).
// @alexkroman1/aai-ui ships no testing entry, and a real session needs a microphone, an
// AudioContext and the agent's socket protocol before it reaches "listening" — so the
// session-bound hooks (useSession, useSessionId, useInbox, useEvent) are swapped for this
// store, and everything else in the package (routeFetch, useRoute, useFlash…) stays real.
// A spec installs it with:
//
//   vi.mock(import("@alexkroman1/aai-ui"), async (original) => ({
//     ...(await original()),
//     ...(await import("./test-ui-session.ts")).sessionHooks,
//   }));

const IDLE: SessionSnapshot = {
  state: "disconnected",
  recording: false,
  micMuted: false,
  apiUrl: "http://localhost:3000/",
  contentVersion: 0,
  messages: [],
  toolCalls: [],
  customEvents: [],
  agentState: null,
  userTranscript: null,
  agentTranscript: null,
  error: null,
  started: false,
  running: false,
};

function actions() {
  return {
    start: vi.fn(),
    cancel: vi.fn(),
    sendText: vi.fn(),
    setMicMuted: vi.fn(),
    resetState: vi.fn(),
    reset: vi.fn(),
    restart: vi.fn(),
    resume: vi.fn(),
    disconnect: vi.fn(),
    toggle: vi.fn(),
    end: vi.fn(),
  };
}

/** An idle, never-started session and its fakes, with fresh action spies. */
function fresh() {
  return {
    session: { ...IDLE, ...actions() },
    /** The session's id as useSessionId() answers it. */
    sessionId: "sess-1" as string | undefined,
    /** The options the page last handed useInbox. */
    inbox: undefined as UseInboxOptions | undefined,
    stopPlayback: vi.fn<() => void>(),
    /** useEvent handlers by event name. */
    events: new Map<string, (data: unknown) => void>(),
  };
}

type Listener = () => void;
const listeners = new Set<Listener>();
const { session: initial, ...fakes } = fresh();
let current: Session = initial;

/** The fake session: what the page reads, and the actions it called. */
export const fakeSession = {
  get current(): Session {
    return current;
  },
  /** Move the session (state, running, error…); mounted hooks re-render. */
  set(patch: Partial<SessionSnapshot>): void {
    current = { ...current, ...patch };
    for (const l of listeners) l();
  },
  ...fakes,
  /** Back to an idle, never-started session with fresh action spies. */
  reset(): void {
    const { session, ...next } = fresh();
    current = session;
    Object.assign(this, next);
  },
};

/** The session-bound hooks, reading {@link fakeSession}. */
export const sessionHooks = {
  useSession(): Session {
    return useSyncExternalStore(
      (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      () => current,
    );
  },
  useSessionId(): string | undefined {
    return fakeSession.sessionId;
  },
  useInbox(options?: UseInboxOptions): UseInboxResult {
    fakeSession.inbox = options;
    return { connected: true, stopPlayback: () => fakeSession.stopPlayback() };
  },
  useEvent<T>(event: string, callback: (data: T) => void): void {
    fakeSession.events.set(event, (data) => callback(data as T));
  },
};
