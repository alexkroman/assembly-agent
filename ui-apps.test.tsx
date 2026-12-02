// @vitest-environment jsdom
// The Apps sheet (ui/apps.tsx), against the agent's real /api routes shape: connected apps
// listed with Disconnect; a search (after a pause, three letters minimum) offering the
// ones not yet connected; Connect opening Composio's tab in the click itself (so a popup
// blocker lets it through) and pointing it at the link; the list re-read when focus comes
// back from that tab; watches listed with Stop; and the sheet closing on Done, Escape or
// the backdrop.

import type { FetchRouteRequest, StubStepAnswer } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import { AppsSheet } from "./ui/apps.tsx";

const API = "http://localhost:3000/api";
const app = (slug: string, name: string, connected = false) => ({
  slug,
  name,
  logo: `https://logos.example/${slug}.png`,
  description: `${name} by its maker`,
  connected,
});

type Server = {
  connected: ReturnType<typeof app>[];
  catalog: ReturnType<typeof app>[];
  watches: { id: string; app: string; instruction: string; createdAt: string }[];
  answer?: (req: FetchRouteRequest) => StubStepAnswer | undefined;
};

/** The agent's app routes over an in-memory account. */
function serve(server: Server) {
  return installStubFetchRoutes([
    (req) => server.answer?.(req),
    (req) => {
      const path = req.pathname.replace("/api", "");
      const search = req.searchParams.get("search");
      if (req.method === "GET" && path === "/apps" && search !== null)
        return { body: { apps: server.catalog } };
      if (req.method === "GET" && path === "/apps") return { body: { apps: server.connected } };
      if (req.method === "GET" && path === "/watches") return { body: { watches: server.watches } };
      if (req.method === "DELETE" && path.startsWith("/apps/")) {
        server.connected = server.connected.filter((a) => `/apps/${a.slug}` !== path);
        return { body: { ok: true } };
      }
      if (req.method === "DELETE" && path.startsWith("/watches/")) {
        server.watches = server.watches.filter((w) => `/watches/${w.id}` !== path);
        return { body: { ok: true } };
      }
    },
  ]);
}

const gmail = app("gmail", "Gmail", true);
const slack = app("slack", "Slack");

/** The tab window.open hands back: its close and where it was sent, recorded. */
function fakeTab() {
  const tab = { close: vi.fn(), location: { href: "" } };
  const opened = new Proxy(window, {
    get: (target, key) =>
      key === "close" ? tab.close : key === "location" ? tab.location : Reflect.get(target, key),
  });
  const open = vi.spyOn(window, "open").mockReturnValue(opened);
  return { tab, open };
}

describe("connected apps", () => {
  test("are listed with our own logo route and a Disconnect button", async () => {
    serve({ connected: [gmail], catalog: [], watches: [] });
    render(<AppsSheet onClose={() => {}} />);
    const item = (await screen.findByText("Gmail")).closest("li");
    if (!item) throw new Error("no row");
    expect(item.querySelector("img")?.getAttribute("src")).toBe("/app-logo/gmail");
    expect(within(item).getByRole("button").textContent).toBe("Disconnect");
  });

  test("none yet says so", async () => {
    serve({ connected: [], catalog: [], watches: [] });
    render(<AppsSheet onClose={() => {}} />);
    expect(await screen.findByText("Nothing connected yet.")).toBeTruthy();
  });

  test("Disconnect deletes that app and re-reads the list", async () => {
    const net = serve({ connected: [gmail], catalog: [], watches: [] });
    render(<AppsSheet onClose={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    expect(await screen.findByText("Nothing connected yet.")).toBeTruthy();
    expect(net.to(`${API}/apps/gmail`).map((h) => h.method)).toEqual(["DELETE"]);
  });

  test("focus coming back from Composio's tab re-reads the list", async () => {
    const net = serve({ connected: [], catalog: [], watches: [] });
    render(<AppsSheet onClose={() => {}} />);
    await screen.findByText("Nothing connected yet.");
    const reads = () => net.hits.filter((h) => h.url === `${API}/apps`).length;
    const before = reads();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await vi.waitFor(() => expect(reads()).toBe(before + 1));
  });

  test("a list that can't be read shows why", async () => {
    serve({
      connected: [],
      catalog: [],
      watches: [],
      answer: (req) =>
        req.pathname === "/api/apps"
          ? { status: 502, body: { error: "Composio is down" } }
          : undefined,
    });
    render(<AppsSheet onClose={() => {}} />);
    expect(await screen.findByText("Composio is down")).toBeTruthy();
  });
});

describe("finding an app", () => {
  test("asks for three letters before searching", async () => {
    const net = serve({ connected: [], catalog: [slack], watches: [] });
    render(<AppsSheet onClose={() => {}} />);
    await userEvent.type(screen.getByLabelText("Find an app"), "sl");
    expect(screen.getByText("Keep typing: at least 3 letters.")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 350));
    expect(net.hits.some((h) => h.searchParams.has("search"))).toBe(false);
  });

  test("offers matches not already connected, once typing pauses", async () => {
    const net = serve({ connected: [gmail], catalog: [gmail, slack], watches: [] });
    render(<AppsSheet onClose={() => {}} />);
    await screen.findByText("Gmail");
    await userEvent.type(screen.getByLabelText("Find an app"), "  a");
    await userEvent.type(screen.getByLabelText("Find an app"), "pps ");
    await screen.findByText("Slack");
    expect(screen.getAllByText("Gmail")).toHaveLength(1); // the connected row only
    // One search, after the pause, trimmed.
    expect(net.hits.filter((h) => h.searchParams.has("search")).map((h) => h.url)).toEqual([
      `${API}/apps?search=apps`,
    ]);
  });

  test("shortening the search hides its results at once, before the next pause", async () => {
    serve({ connected: [], catalog: [slack], watches: [] });
    render(<AppsSheet onClose={() => {}} />);
    await userEvent.type(screen.getByLabelText("Find an app"), "sla");
    await screen.findByText("Slack");
    await userEvent.type(screen.getByLabelText("Find an app"), "{Backspace}");
    expect(screen.queryByText("Slack")).toBeNull();
  });

  test("no match says so", async () => {
    serve({ connected: [], catalog: [], watches: [] });
    render(<AppsSheet onClose={() => {}} />);
    await userEvent.type(screen.getByLabelText("Find an app"), "zzz");
    expect(await screen.findByText("No app by that name.")).toBeTruthy();
  });

  test("a failed search shows why", async () => {
    serve({
      connected: [],
      catalog: [],
      watches: [],
      answer: (req) =>
        req.searchParams.has("search")
          ? { status: 500, body: { error: "search failed" } }
          : undefined,
    });
    render(<AppsSheet onClose={() => {}} />);
    await userEvent.type(screen.getByLabelText("Find an app"), "sla");
    expect(await screen.findByText("search failed")).toBeTruthy();
  });
});

describe("connecting", () => {
  const connectRoute = (url: string | null) => (req: FetchRouteRequest) =>
    req.method === "POST" && req.pathname === "/api/apps/slack/connect"
      ? url
        ? { body: { url } }
        : { status: 400, body: { error: "Slack can't be connected" } }
      : undefined;

  async function search(server: Server) {
    const net = serve(server);
    render(<AppsSheet onClose={() => {}} />);
    await userEvent.type(screen.getByLabelText("Find an app"), "sla");
    await screen.findByText("Slack");
    return net;
  }

  test("opens a tab in the click, then points it at Composio's sign-in", async () => {
    const { tab, open } = fakeTab();
    const net = await search({
      connected: [],
      catalog: [slack],
      watches: [],
      answer: connectRoute("https://connect.composio.dev/link/abc"),
    });
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(screen.getByRole("button", { name: "Connect" })).toHaveProperty("disabled", true);
    await vi.waitFor(() => expect(tab.location.href).toBe("https://connect.composio.dev/link/abc"));
    expect(net.to(`${API}/apps/slack/connect`)[0]?.json).toEqual({
      returnTo: "http://localhost:3000/",
    });
  });

  test("a refused connect closes the blank tab and shows why", async () => {
    const { tab } = fakeTab();
    await search({ connected: [], catalog: [slack], watches: [], answer: connectRoute(null) });
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Slack can't be connected")).toBeTruthy();
    expect(tab.close).toHaveBeenCalled();
  });

  test("with the popup blocked, a refused connect has no tab to close", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    await search({ connected: [], catalog: [slack], watches: [], answer: connectRoute(null) });
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByText("Slack can't be connected")).toBeTruthy();
  });

  test("with the popup blocked, this page goes to the sign-in instead", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const page = { origin: "http://localhost:3000", pathname: "/", href: "http://localhost:3000/" };
    await search({
      connected: [],
      catalog: [slack],
      watches: [],
      answer: connectRoute("https://connect.composio.dev/link/xyz"),
    });
    vi.stubGlobal("location", page);
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await vi.waitFor(() => expect(page.href).toBe("https://connect.composio.dev/link/xyz"));
  });
});

describe("watches", () => {
  test("are listed with the app they watch, and Stop deletes one", async () => {
    const net = serve({
      connected: [],
      catalog: [],
      watches: [{ id: "w1", app: "gmail", instruction: "Tell me when Sam emails", createdAt: "" }],
    });
    render(<AppsSheet onClose={() => {}} />);
    expect(await screen.findByText("Telling you when")).toBeTruthy();
    expect(screen.getByText("(gmail)")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Stop" }));
    await vi.waitFor(() => expect(screen.queryByText("Telling you when")).toBeNull());
    expect(net.to(`${API}/watches/w1`).map((h) => h.method)).toEqual(["DELETE"]);
  });
});

describe("closing", () => {
  test("Done, Escape and the backdrop close it; a click inside does not", async () => {
    serve({ connected: [], catalog: [], watches: [] });
    const onClose = vi.fn();
    render(<AppsSheet onClose={onClose} />);
    const dialog = screen.getByRole("dialog");
    await userEvent.click(within(dialog).getByText("Apps"));
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.keyDown(window, { key: "Escape" });
    const backdrop = dialog.parentElement;
    if (!backdrop) throw new Error("no backdrop");
    await userEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(3);
    await screen.findByText("Nothing connected yet.");
  });
});
