/// <reference types="vite/client" />
import "@alexkroman1/aai-ui/styles.css";
import { mountClient } from "@alexkroman1/aai-ui";
import { ORB_CSS, Orb } from "./ui/orb.tsx";

// The agent keys its conversation history, compacted digests and household memory by
// client id (context.ts). ONE fixed id for every browser makes this page one long
// conversation, wherever and whenever it is opened.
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
  css: ORB_CSS,
  theme: {
    bg: "#070a14",
    primary: "#6d8bff",
    text: "#e7e7ea",
    surface: "#18181b",
    border: "#2a2a30",
  },
});
