import { browserLocation } from "@alexkroman1/aai-ui";

// Where the browser is, for "near me" and "the weather" (context.ts prefers it to the
// saved home address). One handle for the page: client.tsx reads it silently on load
// (`refresh`, only when already allowed) and passes `current` as mountClient's
// `location`, so every connect carries the latest fix; use-orb.ts asks on the press that
// goes live (`request`), so the permission prompt never appears on page load.
export const here = browserLocation();
