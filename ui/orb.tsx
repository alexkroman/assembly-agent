import { lazy, type ReactNode, Suspense, useCallback, useEffect, useState } from "react";
import { AppsSheet } from "./apps.tsx";
import { ArtifactsSheet } from "./artifacts.tsx";
import { type OrbState, useOrb } from "./use-orb.ts";

// CodeMirror is most of the page's weight; only the editor needs it.
const MemoryEditor = lazy(() => import("./memory-editor.tsx"));

const LABEL: Record<OrbState, string> = {
  off: "Start talking",
  connecting: "Connecting, press to stop",
  listening: "Listening, press to stop",
  thinking: "Thinking, press to stop",
  speaking: "Speaking, press to stop",
  error: "Couldn't reach the agent, press to try again",
};

type Sheet = "apps" | "memory" | "artifacts" | null;
const SHEETS: readonly Sheet[] = ["apps", "memory", "artifacts"];

const readSheet = (): Sheet => SHEETS.find((s) => location.hash === `#${s}`) ?? null;

/** Which sheet is open: #apps, #memory or #artifacts in the address, so each can be linked to. */
function useSheet() {
  const [open, setOpen] = useState<Sheet>(readSheet);
  useEffect(() => {
    const sync = () => setOpen(readSheet());
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);
  const close = useCallback(() => {
    history.replaceState(null, "", location.pathname + location.search);
    setOpen(null);
  }, []);
  return { open, close };
}

/** The whole page: one orb. Press to go live, press again to turn it off. */
export function Orb(): ReactNode {
  const { state, live, toggle } = useOrb();
  const sheet = useSheet();
  return (
    <main
      className="orb-stage relative grid place-items-center h-dvh select-none"
      data-state={state}
    >
      <nav aria-label="Settings" className="orb-corner absolute flex gap-1">
        <a
          href="#memory"
          aria-label="Memory: view and edit what the assistant remembers"
          title="Memory"
          className={corner}
        >
          <MemoryIcon />
        </a>
        <a
          href="#artifacts"
          aria-label="Artifacts: pages, documents and files made for you"
          title="Artifacts"
          className={corner}
        >
          <ArtifactsIcon />
        </a>
        <a
          href="#apps"
          aria-label="Apps: connect Gmail, Calendar, Slack and more"
          title="Apps"
          className={corner}
        >
          <AppsIcon />
        </a>
        <a href="/logout" aria-label="Sign out" title="Sign out" className={corner}>
          <SignOutIcon />
        </a>
      </nav>
      <button
        type="button"
        onClick={() => void toggle()}
        aria-pressed={live}
        aria-label={LABEL[state]}
        title={LABEL[state]}
        data-state={state}
        className="orb cursor-pointer"
      >
        {/* The button is the still hit target; only what's inside it moves. */}
        <span className="orb-halo" aria-hidden="true" />
        <span className="orb-ripple" aria-hidden="true" />
        <span className="orb-ripple orb-ripple-2" aria-hidden="true" />
        <span className="orb-sphere" aria-hidden="true">
          <span className="orb-plasma" />
          <span className="orb-plasma orb-plasma-2" />
          <span className="orb-glass" />
        </span>
      </button>
      <span className="sr-only" aria-live="polite">
        {LABEL[state]}
      </span>
      {sheet.open === "apps" && <AppsSheet onClose={sheet.close} />}
      {sheet.open === "artifacts" && <ArtifactsSheet onClose={sheet.close} />}
      {sheet.open === "memory" && (
        <Suspense fallback={null}>
          <MemoryEditor onClose={sheet.close} />
        </Suspense>
      )}
    </main>
  );
}

const corner =
  "grid place-items-center size-11 rounded-full text-aai-text opacity-50 hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-aai-primary";

/** A page with lines: the memory files. */
function MemoryIcon(): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M7 3h7l5 5v13H7z" />
      <path d="M14 3v5h5M10 13h6M10 17h6" />
    </svg>
  );
}

/** A box with a sparkle: things made for them. */
function ArtifactsIcon(): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 8l8-4 8 4v8l-8 4-8-4z" />
      <path d="M4 8l8 4 8-4M12 12v8" />
    </svg>
  );
}

/** An arrow out of a door. */
function SignOutIcon(): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M10 4H5v16h5M14 8l4 4-4 4M18 12H9" />
    </svg>
  );
}

/** Four squares: the usual "apps" glyph. */
function AppsIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
      <rect x="3" y="3" width="7.5" height="7.5" rx="2" />
      <rect x="13.5" y="3" width="7.5" height="7.5" rx="2" />
      <rect x="3" y="13.5" width="7.5" height="7.5" rx="2" />
      <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2" />
    </svg>
  );
}

/**
 * The orb's look per state: a page stylesheet, because it needs keyframes and @property.
 *
 * Two plasma layers (conic gradients, blurred, screen-blended) counter-rotate inside a
 * glass sphere, with a halo behind and ripple rings for speech. A state sets three
 * colours and a tempo; the colours are registered properties, so a change of state
 * crossfades rather than snapping.
 */
export const ORB_CSS = `
@property --c1 { syntax: "<color>"; inherits: true; initial-value: #3b4150; }
@property --c2 { syntax: "<color>"; inherits: true; initial-value: #23283a; }
@property --c3 { syntax: "<color>"; inherits: true; initial-value: #8a90a6; }
@property --glow { syntax: "<number>"; inherits: true; initial-value: 0.15; }

.orb-stage {
  --c1: #3b4150; --c2: #23283a; --c3: #8a90a6; --glow: 0.15; --spin: 40s; --breath: 7s;
  background:
    radial-gradient(60vmax 60vmax at 50% 50%, color-mix(in oklab, var(--c1) calc(var(--glow) * 40%), transparent), transparent 70%),
    #070a14;
  transition: --c1 900ms ease, --c2 900ms ease, --c3 900ms ease, --glow 900ms ease;
}
/* Clear of the notch and the rounded corners: the page runs edge to edge (index.html). */
.orb-corner {
  top: max(1rem, env(safe-area-inset-top));
  right: max(1rem, env(safe-area-inset-right));
}
.orb-corner a { -webkit-tap-highlight-color: transparent; touch-action: manipulation; }

.orb-stage[data-state="connecting"] { --c1: #8fa3c8; --c2: #34405e; --c3: #e6ecff; --glow: 0.3; --spin: 6s; --breath: 1.6s; }
.orb-stage[data-state="listening"]  { --c1: #4d7cff; --c2: #43e0c0; --c3: #9fe4ff; --glow: 0.55; --spin: 18s; --breath: 4s; }
.orb-stage[data-state="thinking"]   { --c1: #8b5cff; --c2: #ff4fb8; --c3: #c9b6ff; --glow: 0.6; --spin: 2.4s; --breath: 1.2s; }
.orb-stage[data-state="speaking"]   { --c1: #19c8ff; --c2: #6f7bff; --c3: #f2fbff; --glow: 0.8; --spin: 7s; --breath: 0.9s; }
.orb-stage[data-state="error"]      { --c1: #ff4a3d; --c2: #6b1410; --c3: #ffb199; --glow: 0.35; --spin: 60s; --breath: 9s; }

.orb {
  position: relative; display: grid; place-items: center;
  width: min(62vw, 18rem); aspect-ratio: 1;
  background: none; border: 0; padding: 0; border-radius: 50%;
  /* iOS: no grey tap flash, no long-press callout, no double-tap zoom delay. */
  -webkit-tap-highlight-color: transparent;
  -webkit-touch-callout: none;
  touch-action: manipulation;
}
.orb > * { grid-area: 1 / 1; border-radius: 50%; pointer-events: none; }

.orb-halo {
  width: 150%; height: 150%;
  background: radial-gradient(closest-side, color-mix(in oklab, var(--c1) 55%, transparent), transparent);
  filter: blur(28px);
  opacity: calc(0.25 + var(--glow) * 0.75);
  animation: orb-breathe var(--breath) ease-in-out infinite;
}

.orb-sphere {
  position: relative; width: 100%; height: 100%; overflow: hidden; isolation: isolate;
  /* Safari won't clip composited children (the blurred, blended, spinning plasma) to a
     border-radius, so they showed as a square there; a clip-path it does honour. */
  clip-path: circle(50%);
  background: radial-gradient(circle at 50% 60%, var(--c2), color-mix(in oklab, var(--c2) 30%, #05070d) 75%);
  box-shadow:
    inset 0 -1.2rem 2.5rem color-mix(in oklab, var(--c2) 60%, black),
    inset 0 0.6rem 1.6rem color-mix(in oklab, var(--c3) 25%, transparent);
  animation: orb-breathe var(--breath) ease-in-out infinite;
  transition: transform 250ms ease;
}
/* Hover only where there is a pointer: on a phone it would stick after a tap. */
@media (hover: hover) { .orb:hover .orb-sphere { transform: scale(1.025); } }
.orb:active .orb-sphere { transform: scale(0.97); }

.orb-plasma {
  position: absolute; inset: -30%;
  background: conic-gradient(from 0deg, var(--c1), transparent 22%, var(--c3) 38%, transparent 52%, var(--c2) 68%, transparent 82%, var(--c1));
  filter: blur(22px) saturate(1.3);
  mix-blend-mode: screen;
  opacity: calc(0.35 + var(--glow) * 0.65);
  animation: orb-spin var(--spin) linear infinite;
  will-change: rotate;
}
.orb-plasma-2 {
  inset: -10% -40% -50% -10%;
  background: conic-gradient(from 180deg at 40% 60%, transparent, var(--c2) 18%, transparent 40%, var(--c1) 60%, transparent 78%);
  animation-direction: reverse;
  animation-duration: calc(var(--spin) * 1.6);
}

/* The light on the glass: a highlight up and to the left, and a rim that catches the colour. */
.orb-glass {
  position: absolute; inset: 0; border-radius: 50%;
  background:
    radial-gradient(38% 28% at 34% 24%, rgb(255 255 255 / 0.55), rgb(255 255 255 / 0) 70%),
    radial-gradient(circle at 50% 50%, transparent 62%, color-mix(in oklab, var(--c3) 22%, transparent) 72%, transparent 74%);
  mix-blend-mode: soft-light;
}
/* The hairline edge of the glass: drawn inside, since the sphere's clip-path would cut
   an outer shadow off. Not blended, so it reads on every state. */
.orb-sphere::after {
  content: ""; position: absolute; inset: 0; border-radius: 50%;
  box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--c3) 22%, transparent);
}

/* Connecting: a single light travelling the rim. */
.orb-stage[data-state="connecting"] .orb-glass {
  background:
    radial-gradient(38% 28% at 34% 24%, rgb(255 255 255 / 0.5), rgb(255 255 255 / 0) 70%),
    conic-gradient(from 0deg, transparent 0 80%, color-mix(in oklab, var(--c3) 90%, transparent) 95%, transparent);
  mask: radial-gradient(circle, transparent 64%, black 66%);
  mix-blend-mode: screen;
  animation: orb-spin 1.4s linear infinite;
}

/* Speaking: sound leaving the orb, as rings. */
.orb-ripple {
  width: 100%; height: 100%; opacity: 0;
  border: 2px solid color-mix(in oklab, var(--c3) 70%, transparent);
}
.orb-stage[data-state="speaking"] .orb-ripple { animation: orb-ripple 1.8s cubic-bezier(0.2, 0.6, 0.3, 1) infinite; }
.orb-stage[data-state="speaking"] .orb-ripple-2 { animation-delay: 0.9s; }

/* Thinking: the core tightens while the swirl races. */
.orb-stage[data-state="thinking"] .orb-sphere { animation: orb-think var(--breath) ease-in-out infinite; }

/* Off and error sit still: the page is open all day, and an idle orb should cost nothing. */
.orb-stage[data-state="off"] :is(.orb-sphere, .orb-plasma, .orb-halo),
.orb-stage[data-state="error"] :is(.orb-sphere, .orb-plasma, .orb-halo) { animation-play-state: paused; }

@keyframes orb-spin { to { rotate: 1turn; } }
@keyframes orb-breathe { 50% { scale: 1.035; } }
@keyframes orb-think { 50% { scale: 0.95; } }
@keyframes orb-ripple {
  0% { scale: 1; opacity: 0.7; }
  100% { scale: 1.55; opacity: 0; }
}

.orb:focus-visible { outline: 2px solid var(--c3); outline-offset: 3px; }

@media (prefers-reduced-motion: reduce) {
  .orb-stage *, .orb-stage { animation: none !important; }
}
`;
