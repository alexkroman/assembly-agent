// @vitest-environment jsdom
// The page entry (client.tsx), which runs as it loads: it mounts the orb as client "web"
// (server.mjs swaps in the signed-in user) with the live location read on every connect,
// tells the agent the browser's time zone, reads the location silently when already
// allowed, and closes the tab Composio sent back after connecting an app.

import type { ClientConfig } from "@alexkroman1/aai-ui";
import { expect, test, vi } from "vitest";
import { installFetchRoutes } from "./test-fetch.ts";

const mounted = vi.hoisted(() => [] as unknown[]);

// mountClient opens a real session (socket, microphone): record what it's given instead.
// (The string form: a handle needs a live BrowserSession, which this stand-in never builds.)
vi.mock("@alexkroman1/aai-ui", async (original) => ({
  ...(await original<object>()),
  mountClient: (config: ClientConfig) => {
    mounted.push(config);
  },
}));

const TIMEZONE = "PUT http://localhost:3000/api/timezone";

function geolocation(state: PermissionState) {
  const asks: number[] = [];
  // react-dom reads userAgent as the page reloads (vi.resetModules), so keep it.
  vi.stubGlobal("navigator", {
    userAgent: navigator.userAgent,
    permissions: { query: () => Promise.resolve({ state }) },
    geolocation: {
      getCurrentPosition: (
        ok: (p: { coords: { latitude: number; longitude: number } }) => void,
      ) => {
        asks.push(1);
        ok({ coords: { latitude: 48.8566, longitude: 2.3522 } });
      },
    },
  });
  return asks;
}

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

const flush = () => new Promise((r) => setTimeout(r, 0));

test("mounts the orb as the placeholder client with the page's look", async () => {
  geolocation("denied");
  installFetchRoutes({ [TIMEZONE]: { body: { ok: true } } });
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

test("tells the agent the browser's time zone, as client web", async () => {
  geolocation("denied");
  const net = installFetchRoutes({ [TIMEZONE]: { body: { ok: true } } });
  await load();
  await vi.waitFor(() => expect(net.hits).toHaveLength(1));
  expect(net.hits[0]?.url).toBe("http://localhost:3000/api/timezone?client=web");
  expect(net.hits[0]?.json).toEqual({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
});

test("a time zone the server refuses doesn't break the page", async () => {
  geolocation("denied");
  const net = installFetchRoutes({ [TIMEZONE]: { status: 500, body: { error: "down" } } });
  await load();
  await vi.waitFor(() => expect(net.hits[0]?.status).toBe(500));
  await flush(); // an unhandled rejection would fail the run here
});

test("an allowed location is read on load and carried on every connect", async () => {
  const asks = geolocation("granted");
  installFetchRoutes({ [TIMEZONE]: { body: { ok: true } } });
  const { config } = await load();
  await vi.waitFor(() => expect(asks).toHaveLength(1));
  const where = config.location;
  expect(typeof where === "function" ? where() : where).toBe("48.8566,2.3522");
});

test("without permission, loading the page never asks for the location", async () => {
  const asks = geolocation("prompt");
  installFetchRoutes({ [TIMEZONE]: { body: { ok: true } } });
  const { config } = await load();
  await flush();
  expect(asks).toEqual([]);
  expect(
    typeof config.location === "function" ? config.location() : "not a getter",
  ).toBeUndefined();
});

test("the tab Composio sends back after connecting closes itself and drops the query", async () => {
  geolocation("denied");
  installFetchRoutes({ [TIMEZONE]: { body: { ok: true } } });
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  await load("/?connected_account_id=ca_123&status=success");
  expect(close).toHaveBeenCalledOnce();
  expect(`${location.pathname}${location.search}`).toBe("/");
});

test("an ordinary load keeps its tab and address", async () => {
  geolocation("denied");
  installFetchRoutes({ [TIMEZONE]: { body: { ok: true } } });
  const close = vi.spyOn(window, "close").mockImplementation(() => {});
  await load("/?utm=mail#apps");
  expect(close).not.toHaveBeenCalled();
  expect(`${location.pathname}${location.search}${location.hash}`).toBe("/?utm=mail#apps");
});
