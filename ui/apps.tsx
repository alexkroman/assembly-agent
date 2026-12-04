import { useRoute, useRouteMutation } from "@alexkroman1/aai-ui";
import { type ReactNode, useEffect, useState } from "react";
import { MIN_APP_SEARCH } from "../src/apps/app-search.ts";
import { sheetButton as small, useEscapeToClose } from "./sheet.ts";

// The integrations the agent acts on (apps.ts, Composio): Gmail, Calendar, Slack… Opened
// from the corner of the orb page, or straight from the link /#apps. Connecting opens
// Composio's own sign-in in a new tab, which comes back to this page (client.tsx closes
// it); the list is polled so the new connection shows up on its own.

type AppRow = { slug: string; name: string; logo: string; description: string; connected: boolean };
type WatchRow = { id: string; app: string; instruction: string; createdAt: string };

export function AppsSheet({ onClose }: { onClose: () => void }): ReactNode {
  useEscapeToClose(onClose);

  return (
    <div className="fixed inset-0 z-10 flex justify-end bg-black/50" onClick={onClose}>
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="apps-title"
        className="flex flex-col gap-4 w-full max-w-sm h-full p-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] overflow-y-auto overscroll-contain bg-aai-surface border-l border-aai-border text-aai-text"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between">
          <h2 id="apps-title" className="text-base font-semibold">
            Apps
          </h2>
          <button type="button" className={small} onClick={onClose}>
            Done
          </button>
        </header>
        <Apps />
      </section>
    </div>
  );
}

function Apps(): ReactNode {
  const connected = useRoute<{ apps: AppRow[] }>("/apps", { pollMs: 30_000 });
  // A connection is made in Composio's tab, which hands focus back here: re-read then.
  useEffect(() => {
    const reload = () => connected.reload();
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, [connected.reload]);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const { run, busy, error: failed } = useRouteMutation({ onSettled: connected.reload });

  // Search once typing pauses; Composio needs MIN_APP_SEARCH letters.
  useEffect(() => {
    const id = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(id);
  }, [search]);
  const results = useRoute<{ apps: AppRow[] }>(
    query.length >= MIN_APP_SEARCH ? `/apps?search=${encodeURIComponent(query)}` : null,
  );
  const searching = search.trim().length >= MIN_APP_SEARCH && query.length >= MIN_APP_SEARCH;
  const found = searching ? results.data?.apps : undefined;
  const problem = failed ?? connected.error ?? (searching ? results.error : undefined);

  const connect = (slug: string) => {
    // Opened in the click so a popup blocker lets it through, pointed at the link after.
    const tab = window.open("", "_blank");
    const returnTo = `${location.origin}${location.pathname}`;
    void run<{ url: string }>("POST", `/apps/${slug}/connect`, { returnTo }, { key: slug }).then(
      (a) => {
        if (!a) tab?.close();
        else if (tab) tab.location.href = a.url;
        else location.href = a.url;
      },
    );
  };
  const disconnect = (slug: string) =>
    void run("DELETE", `/apps/${slug}`, undefined, { key: slug });

  const isConnected = new Set(connected.data?.apps.map((a) => a.slug));
  const row = (a: AppRow) => (
    <li key={a.slug} className="flex gap-3 items-center">
      {/* Served by our own server (server.mjs appLogo): the page's CSP allows only 'self'. */}
      <img src={`/app-logo/${a.slug}`} alt="" className="size-6 rounded shrink-0" />
      <span className="text-sm flex-1 min-w-0 truncate" title={a.description}>
        {a.name}
      </span>
      <button
        type="button"
        className={small}
        disabled={busy === a.slug}
        onClick={() => (isConnected.has(a.slug) ? disconnect(a.slug) : connect(a.slug))}
      >
        {isConnected.has(a.slug) ? "Disconnect" : "Connect"}
      </button>
    </li>
  );

  return (
    <>
      <p className="text-sm opacity-60 leading-relaxed">
        Accounts the agent can use, for things like “what's on my calendar” or “email Sam I'm late”.
      </p>
      {connected.data &&
        (connected.data.apps.length ? (
          <ul className="flex flex-col gap-3">{connected.data.apps.map(row)}</ul>
        ) : (
          <p className="text-sm opacity-60">Nothing connected yet.</p>
        ))}
      <label htmlFor="app-search" className="sr-only">
        Find an app
      </label>
      <input
        id="app-search"
        className="px-3 py-2 rounded-lg bg-aai-bg border border-aai-border text-base sm:text-sm outline-none focus:border-aai-primary"
        value={search}
        placeholder="Find an app to connect, e.g. Gmail"
        autoComplete="off"
        onChange={(e) => setSearch(e.target.value)}
      />
      {search.trim() && search.trim().length < MIN_APP_SEARCH && (
        <p className="text-xs opacity-60">Keep typing: at least {MIN_APP_SEARCH} letters.</p>
      )}
      {found && (
        <ul className="flex flex-col gap-3">
          {found.length ? (
            found.filter((a) => !isConnected.has(a.slug)).map(row)
          ) : (
            <li className="text-sm opacity-60">No app by that name.</li>
          )}
        </ul>
      )}
      <Watches />
      {problem && <p className="text-sm text-red-400">{problem}</p>}
    </>
  );
}

/** What the agent was asked to tell them about ("tell me when Sam emails"), to stop. */
function Watches(): ReactNode {
  const { data, reload } = useRoute<{ watches: WatchRow[] }>("/watches", { pollMs: 15_000 });
  const { run, busy } = useRouteMutation({ onSettled: reload });
  if (!data?.watches.length) return null;
  return (
    <section className="flex flex-col gap-2 pt-2 border-t border-aai-border">
      <h3 className="text-sm font-semibold">Telling you when</h3>
      <ul className="flex flex-col gap-3">
        {data.watches.map((w) => (
          <li key={w.id} className="flex gap-2 items-start justify-between">
            <span className="text-sm [overflow-wrap:anywhere]">
              {w.instruction} <span className="text-xs opacity-60">({w.app})</span>
            </span>
            <button
              type="button"
              className={`${small} shrink-0`}
              disabled={busy === w.id}
              onClick={() => void run("DELETE", `/watches/${w.id}`, undefined, { key: w.id })}
            >
              Stop
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
