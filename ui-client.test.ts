// @vitest-environment jsdom
// The page entry (client.tsx), which runs as it loads: it mounts the orb as client "web"
// (server.mjs swaps in the signed-in user) with the live location read on every connect,
// reads the location silently when already
// allowed, and closes the tab Composio sent back after connecting an app.

import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import type { ClientConfig } from "@alexkroman1/aai-ui";
import { expect, test, vi } from "vitest";
import { fakeNavigator, flush } from "./test-ui-browser.ts";

const mounted = vi.hoisted(() => [] as unknown[]);

// mountClient opens a real session (socket, microphone): record what it's given instead.
// (The string form: a handle needs a live BrowserSession, which this stand-in never builds.)
vi.mock("@alexkroman1/aai-ui", async (original) => ({
  ...(await original<object>()),
  mountClient: (config: ClientConfig) => {
    mounted.push(config);
  },
}));

async function load(url = "/") {
  history.replaceState(null, "", url);
  mounted.length = 0;
  vi.resetModules();
  await import("./client.tsx");
  const config = mounted[0];
  if (!isConfig(config)) throw new Error("nothing mounted");
  return { config, orb: await import("./ui/orb.tsx") };
}

function isConfig(value: unknown): value is ClientConfig {
  return typeof value === "object" && value !== null && "component" in value;
}

test("mounts the orb as the placeholder client with the page's look", async () => {
  fakeNavigator("denied");
  installStubFetchRoutes({});
  const { config, orb } = await load();
  expect(mounted).toHaveLength(1);
  expect(config).toMatchObject({
    component: orb.Orb,
    client: "web",
    css: orb.ORB_CSS,
    theme: {
      bg: "#070a14",
      primary: "#6d8bff",
      text: "#e7e7ea",
      surface: "#18181b",
      border: "#2a2a30",
    },
  });
});

test("an allowed location is read on load and carried on every connect", async () => {
  const nav = fakeNavigator("granted");
  installStubFetchRoutes({});
  const { config } = await load();
  await vi.waitFor(() => expect(nav.asks).toHaveLength(1));
  nav.pending[0]?.ok(48.8566, 2.3522);
  await flush();
  const where = config.location;
  expect(typeof where === "function" ? where() : where).toBe("48.8566,2.3522");
});

test("the mic opens with the Microphone sheet's saved choices, read on every open", async () => {
  fakeNavigator("denied");
  installStubFetchRoutes({});
  localStorage.removeItem("assembly-agent:mic");
  const { config } = await load();
  const mic = config.micProcessing;
  if (typeof mic !== "function") throw new Error("micProcessing is not a getter");
  expect(mic()).toEqual({});
  localStorage.setItem("assembly-agent:mic", JSON.stringify({ voiceIsolation: true }));
  window.dispatchEvent(new StorageEvent("storage", { key: "assembly-agent:mic" }));
  expect(mic()).toEqual({ voiceIsolation: true });
  localStorage.removeItem("assembly-agent:mic");
});

test("without permission, loading the page never asks for the location", async () => {
  const nav = fakeNavigator("prompt");
  installStubFetchRoutes({});
  const { config } = await load();
  await flush();
  expect(nav.asks).toEqual([]);
  expect(
    typeof config.location === "function" ? config.location() : "not a getter",
  ).toBeUndefined();
});

test("the tab Composio sends back after connecting closes itself and drops the query", async () => {
  fakeNavigator("denied");
  installStubFetchRoutes({});
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  await load("/?connected_account_id=ca_123&status=success");
  expect(close).toHaveBeenCalledOnce();
  expect(`${location.pathname}${location.search}`).toBe("/");
});

test("back from the sign-in that connected their key, the marker is dropped and the rest kept", async () => {
  fakeNavigator("denied");
  installStubFetchRoutes({});
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  await load("/?connect=1&utm=mail#apps");
  expect(close).not.toHaveBeenCalled();
  expect(`${location.pathname}${location.search}${location.hash}`).toBe("/?utm=mail#apps");
});

test("an ordinary load keeps its tab and address", async () => {
  fakeNavigator("denied");
  installStubFetchRoutes({});
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  await load("/?utm=mail#apps");
  expect(close).not.toHaveBeenCalled();
  expect(`${location.pathname}${location.search}${location.hash}`).toBe("/?utm=mail#apps");
});
