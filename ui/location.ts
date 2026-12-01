// Where the browser is, for "near me" and "the weather" (context.ts prefers it to the
// saved home address). Asked the first time they go live, a gesture, so the permission
// prompt appears when they reach for the orb, not on page load; after that read silently
// whenever the permission is already granted. Every connect carries the latest fix as
// `?location=lat,lng` (mountClient's `location`, client.tsx).

const MAX_AGE_MS = 10 * 60 * 1000;
const ASK_TIMEOUT_MS = 8000;

let fix: string | undefined;
let fixedAt = 0;

/** The latest fix as "lat,lng", or undefined: read on every connect attempt. */
export function currentLocation(): string | undefined {
  return fix;
}

function read(timeout: number): Promise<void> {
  return new Promise((resolve) => {
    if (!("geolocation" in navigator)) return resolve();
    navigator.geolocation.getCurrentPosition(
      (p) => {
        // Four decimals is about 10 m: plenty for weather and "near me".
        fix = `${p.coords.latitude.toFixed(4)},${p.coords.longitude.toFixed(4)}`;
        fixedAt = Date.now();
        resolve();
      },
      () => resolve(), // declined or unavailable: the home address stands
      { timeout, maximumAge: MAX_AGE_MS, enableHighAccuracy: false },
    );
  });
}

async function permission(): Promise<PermissionState | "unknown"> {
  try {
    return (await navigator.permissions.query({ name: "geolocation" })).state;
  } catch {
    return "unknown";
  }
}

/** On load: a silent read when they already allowed it, never a prompt. */
export async function refreshLocationQuietly(): Promise<void> {
  if ((await permission()) === "granted") await read(ASK_TIMEOUT_MS);
}

/**
 * Before going live: ask (the browser's prompt) the first time, and wait for the answer
 * so this connect already carries it; afterwards refresh a stale fix without waiting.
 */
export async function locationBeforeLive(): Promise<void> {
  const state = await permission();
  if (state === "denied") return;
  if (state === "prompt" || (state === "unknown" && !fix)) {
    await read(ASK_TIMEOUT_MS);
    return;
  }
  if (Date.now() - fixedAt > MAX_AGE_MS) void read(ASK_TIMEOUT_MS);
}
