import { vi } from "vitest";

// The browser's geolocation as the UI specs (ui-*.test.ts[x]) drive it: a permission state
// and a getCurrentPosition that answers only when the test says so.

type Answer = { ok: (lat: number, lng: number) => void; fail: () => void };

export type FakeNavigator = {
  /** The options of every getCurrentPosition call, in order. */
  asks: PositionOptions[];
  /** The unanswered calls, in order: answer one with a fix or a failure. */
  pending: Answer[];
  permission: (() => Promise<{ state: PermissionState }>) | undefined;
};

/**
 * Stub `navigator` with geolocation that answers when told and a permissions API answering
 * `state` (an Error: the API rejects). `geolocation: false` leaves geolocation out. The
 * current userAgent is kept, since react-dom reads it as a page reloads (vi.resetModules).
 */
export function fakeNavigator(
  state: PermissionState | Error,
  { geolocation = true }: { geolocation?: boolean } = {},
): FakeNavigator {
  const fake: FakeNavigator = {
    asks: [],
    pending: [],
    permission: () => (state instanceof Error ? Promise.reject(state) : Promise.resolve({ state })),
  };
  const geo = {
    getCurrentPosition(
      ok: (p: { coords: { latitude: number; longitude: number } }) => void,
      fail: () => void,
      options: PositionOptions,
    ) {
      fake.asks.push(options);
      fake.pending.push({
        ok: (latitude, longitude) => ok({ coords: { latitude, longitude } }),
        fail,
      });
    },
  };
  vi.stubGlobal("navigator", {
    userAgent: navigator.userAgent,
    permissions: { query: () => fake.permission?.() },
    ...(geolocation ? { geolocation: geo } : {}),
  });
  return fake;
}

/** Settle promise chains that wait on nothing but microtasks. */
export const flush = () => new Promise((r) => setTimeout(r, 0));
