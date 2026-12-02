// @vitest-environment jsdom
// The browser's location (ui/location.ts): the permission prompt may appear only when they
// go live (a gesture), never on page load; a granted permission is read silently; and a
// fix older than ten minutes is refreshed without holding up the connect. Each test loads
// the module fresh, since the last fix is module state.
import { describe, expect, test, vi } from "vitest";
import { fakeNavigator, flush } from "./test-ui-browser.ts";

async function load() {
  vi.resetModules();
  return import("./ui/location.ts");
}

describe("on page load", () => {
  test("a granted permission is read silently, rounded to about ten metres", async () => {
    const nav = fakeNavigator("granted");
    const loc = await load();
    const done = loc.refreshLocationQuietly();
    await flush();
    expect(nav.asks).toEqual([{ timeout: 8000, maximumAge: 600_000, enableHighAccuracy: false }]);
    nav.pending[0]?.ok(51.507_351, -0.127_758);
    await done;
    expect(loc.currentLocation()).toBe("51.5074,-0.1278");
  });

  test("never prompts: an unanswered permission is left alone", async () => {
    const nav = fakeNavigator("prompt");
    const loc = await load();
    await loc.refreshLocationQuietly();
    expect(nav.asks).toEqual([]);
    expect(loc.currentLocation()).toBeUndefined();
  });

  test("a browser without the permissions API is not asked either", async () => {
    const nav = fakeNavigator(new TypeError("permissions.query unsupported"));
    const loc = await load();
    await loc.refreshLocationQuietly();
    expect(nav.asks).toEqual([]);
  });

  test("a granted read that then fails leaves no location (the home address stands)", async () => {
    const nav = fakeNavigator("granted");
    const loc = await load();
    const done = loc.refreshLocationQuietly();
    await flush();
    nav.pending[0]?.fail();
    await done;
    expect(loc.currentLocation()).toBeUndefined();
  });

  test("a browser with no geolocation at all is simply skipped", async () => {
    const nav = fakeNavigator("granted", { geolocation: false });
    const loc = await load();
    await loc.refreshLocationQuietly();
    expect(nav.asks).toEqual([]);
    expect(loc.currentLocation()).toBeUndefined();
  });
});

describe("going live", () => {
  test("the first time, it asks and the connect waits for their answer", async () => {
    const nav = fakeNavigator("prompt");
    const loc = await load();
    let ready = false;
    const done = loc.locationBeforeLive().then(() => {
      ready = true;
    });
    await flush();
    expect(nav.asks).toHaveLength(1);
    expect(ready).toBe(false);
    nav.pending[0]?.ok(40.7128, -74.006);
    await done;
    expect(loc.currentLocation()).toBe("40.7128,-74.0060");
  });

  test("a refusal is never asked again", async () => {
    const nav = fakeNavigator("denied");
    const loc = await load();
    await loc.locationBeforeLive();
    expect(nav.asks).toEqual([]);
  });

  test("without the permissions API it asks while there is no fix yet, then stops asking", async () => {
    const nav = fakeNavigator(new TypeError("unsupported"));
    const loc = await load();
    const first = loc.locationBeforeLive();
    await flush();
    nav.pending[0]?.ok(1, 2);
    await first;
    expect(loc.currentLocation()).toBe("1.0000,2.0000");

    await loc.locationBeforeLive();
    expect(nav.asks).toHaveLength(1);
  });

  test("a fresh fix is used as is; a stale one is refreshed without waiting", async () => {
    const nav = fakeNavigator("granted");
    const loc = await load();
    const t0 = 1_800_000_000_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(t0);
    const quiet = loc.refreshLocationQuietly();
    await flush();
    nav.pending[0]?.ok(10, 20);
    await quiet;

    now.mockReturnValue(t0 + 10 * 60 * 1000);
    await loc.locationBeforeLive();
    expect(nav.asks).toHaveLength(1);

    now.mockReturnValue(t0 + 10 * 60 * 1000 + 1);
    await loc.locationBeforeLive(); // returns before the browser answers
    expect(nav.asks).toHaveLength(2);
    expect(loc.currentLocation()).toBe("10.0000,20.0000");
    nav.pending[1]?.ok(11, 21);
    expect(loc.currentLocation()).toBe("11.0000,21.0000");
  });
});
