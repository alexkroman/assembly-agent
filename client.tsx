/// <reference types="vite/client" />
import "@alexkroman1/aai-ui/styles.css";
import { mountClient, routeFetch } from "@alexkroman1/aai-ui";
import { currentLocation, refreshLocationQuietly } from "./ui/location.ts";
import { ORB_CSS, Orb } from "./ui/orb.tsx";

// A placeholder: server.mjs overwrites ?client= on every request and socket with the
// signed-in user's id, which is what the agent keys their history and memory by.
const CLIENT_ID = "web";

// Connecting an app (ui/apps.tsx) opens Composio in a tab of its own, which comes back
// here with ?connected_account_id=. That tab is done: the page that opened it polls the
// app list. Close it (only works on a tab a script opened), else drop the query.
const back = new URL(location.href);
if (back.searchParams.has("connected_account_id")) {
  window.close();
  back.search = "";
  history.replaceState(null, "", back);
}

mountClient({
  component: Orb,
  client: CLIENT_ID,
  // Read on every connect: their live location when they shared it (ui/location.ts).
  location: currentLocation,
  css: ORB_CSS,
  theme: {
    bg: "#070a14",
    primary: "#6d8bff",
    text: "#e7e7ea",
    surface: "#18181b",
    border: "#2a2a30",
  },
});

// What "now" and "at five" mean for them (local-time.ts): the browser's zone, every load.
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
void routeFetch("PUT", "/timezone", { timezone }, { client: CLIENT_ID }).catch(() => {});
void refreshLocationQuietly();
