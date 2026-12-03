// @vitest-environment jsdom
// The Artifacts sheet (ui/artifacts.tsx), against the agent's /api/artifacts shape: each
// artifact listed with its kind, file name and status; a ready one opens in a tab of its
// own (served sandboxed by server.mjs) or downloads; Delete deletes it and re-reads the
// list; the list is polled so one being built turns up ready; and the sheet closes on
// Done or the backdrop.

import type { FetchRouteRequest, StubStepAnswer } from "@alexkroman1/aai/testing";
import { installStubFetchRoutes } from "@alexkroman1/aai/testing/vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, test, vi } from "vitest";
import type { ArtifactEntry } from "./artifacts.ts";
import { ArtifactsSheet, POLL_MS, statusText } from "./ui/artifacts.tsx";

const API = "http://localhost:3000/api";

const entry = (over: Partial<ArtifactEntry> = {}): ArtifactEntry => ({
  slug: "trip-planner",
  kind: "page",
  extension: "html",
  name: "Trip Planner",
  status: "ready",
  error: null,
  updated_at: "2026-12-01T10:00:00Z",
  ...over,
});

type Server = {
  artifacts: ArtifactEntry[];
  answer?: (req: FetchRouteRequest) => StubStepAnswer | undefined;
};

function serve(server: Server) {
  return installStubFetchRoutes([
    (req) => server.answer?.(req),
    (req) => {
      const path = req.pathname.replace("/api", "");
      if (req.method === "GET" && path === "/artifacts") {
        return { body: { artifacts: server.artifacts } };
      }
      if (req.method === "DELETE" && path.startsWith("/artifacts/")) {
        server.artifacts = server.artifacts.filter((a) => `/artifacts/${a.slug}` !== path);
        return { body: { deleted: true } };
      }
    },
  ]);
}

const rowOf = async (name: string) => {
  const li = (await screen.findByText(name)).closest("li");
  if (!li) throw new Error(`no row for ${name}`);
  return li;
};

describe("the list", () => {
  test("a ready one opens in its own tab or downloads, by its file name", async () => {
    serve({ artifacts: [entry()] });
    render(<ArtifactsSheet onClose={() => {}} />);
    const li = await rowOf("Trip Planner");
    expect(li.textContent).toContain("Page · trip-planner.html · Ready");
    const open = within(li).getByRole("link", { name: "Open" });
    expect(open.getAttribute("href")).toBe("/artifacts/trip-planner.html");
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    const download = within(li).getByRole("link", { name: "Download" });
    expect(download.getAttribute("href")).toBe("/artifacts/trip-planner.html?download=1");
    expect(download.getAttribute("download")).toBe("trip-planner.html");
  });

  test("one building or failed has nothing to open yet, only Delete", async () => {
    serve({
      artifacts: [
        entry({
          slug: "quotes",
          name: "Quotes",
          kind: "spreadsheet",
          extension: "csv",
          status: "building",
        }),
        entry({
          slug: "cal",
          name: "Cal",
          kind: "other",
          extension: "ics",
          status: "failed",
          error: "No dates given.",
        }),
      ],
    });
    render(<ArtifactsSheet onClose={() => {}} />);
    const building = await rowOf("Quotes");
    expect(building.textContent).toContain("Spreadsheet · quotes.csv · Building…");
    expect(within(building).queryByRole("link")).toBeNull();
    const failed = await rowOf("Cal");
    expect(failed.textContent).toContain("File · cal.ics · Failed: No dates given.");
    expect(within(failed).getByRole("button").textContent).toBe("Delete");
  });

  test("nothing yet says so", async () => {
    serve({ artifacts: [] });
    render(<ArtifactsSheet onClose={() => {}} />);
    expect(await screen.findByText("Nothing made yet.")).toBeTruthy();
  });

  test("Delete deletes that one and re-reads the list", async () => {
    const net = serve({ artifacts: [entry()] });
    render(<ArtifactsSheet onClose={() => {}} />);
    await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Nothing made yet.")).toBeTruthy();
    expect(net.to(`${API}/artifacts/trip-planner`).map((h) => h.method)).toEqual(["DELETE"]);
  });

  test("the list is polled, so one being built turns up ready", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const server: Server = { artifacts: [entry({ status: "building" })] };
      serve(server);
      render(<ArtifactsSheet onClose={() => {}} />);
      expect((await rowOf("Trip Planner")).textContent).toContain("Building…");
      server.artifacts = [entry()];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_MS + 100);
      });
      expect(await screen.findByRole("link", { name: "Open" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a list that can't be read shows why", async () => {
    serve({
      artifacts: [],
      answer: (req) =>
        req.pathname === "/api/artifacts"
          ? { status: 502, body: { error: "Supabase is down" } }
          : undefined,
    });
    render(<ArtifactsSheet onClose={() => {}} />);
    expect(await screen.findByText("Supabase is down")).toBeTruthy();
  });
});

describe("the sheet", () => {
  test("Done and the backdrop close it; a click inside doesn't", async () => {
    serve({ artifacts: [] });
    const onClose = vi.fn();
    const { container } = render(<ArtifactsSheet onClose={onClose} />);
    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    const backdrop = container.firstElementChild;
    if (!backdrop) throw new Error("no backdrop");
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  test("the status line says why a build failed, when it knows", () => {
    expect(statusText({ status: "failed", error: null })).toBe("Failed");
    expect(statusText({ status: "ready", error: null })).toBe("Ready");
  });
});
