import { createStoredValue, type MicProcessing } from "@alexkroman1/aai-ui";

// How the browser processes the microphone before the agent hears it, chosen by the user
// on the Microphone sheet (ui/mic-sheet.tsx) and remembered in this browser: the right
// choice depends on the device and the room, not the account. client.tsx passes
// `micProcessing` to mountClient, which reads it each time the mic opens, so a change
// takes effect the next time the user starts talking.

export type MicFlag = keyof MicProcessing;

/** The four switches, in the order the sheet shows them, with the SDK's default for each. */
export const MIC_FLAGS: readonly {
  flag: MicFlag;
  label: string;
  hint: string;
  initial: boolean;
}[] = [
  {
    flag: "echoCancellation",
    label: "Echo cancellation",
    hint: "Keeps the assistant from hearing itself. Turn off only with headphones.",
    initial: true,
  },
  {
    flag: "voiceIsolation",
    label: "Voice isolation",
    hint: "Your device's voice filter, where it has one. Can cut quiet speech.",
    initial: false,
  },
  {
    flag: "noiseSuppression",
    label: "Noise suppression",
    hint: "Filters steady background noise. Can cut quiet speech.",
    initial: false,
  },
  {
    flag: "autoGainControl",
    label: "Automatic gain",
    hint: "Evens out your volume. Can make it harder to tell when you've stopped.",
    initial: false,
  },
];

/** Each flag's default, by name. */
const DEFAULTS = Object.fromEntries(MIC_FLAGS.map((f) => [f.flag, f.initial])) as Record<
  MicFlag,
  boolean
>;

/** The saved choices as JSON: only the flags the user changed from the default. */
export const micStore = createStoredValue("assembly-agent:mic");

/** The saved choices, keeping only known flags set to true or false; anything else is dropped. */
export function parseMic(raw: string): MicProcessing {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof value !== "object" || value === null) return {};
  const out: MicProcessing = {};
  for (const { flag } of MIC_FLAGS) {
    const v = (value as Record<string, unknown>)[flag];
    if (typeof v === "boolean") out[flag] = v;
  }
  return out;
}

/** What the mic opens with now: mountClient's `micProcessing` getter. */
export const micProcessing = (): MicProcessing => parseMic(micStore.get());

/** Whether `flag` is on: the saved choice, else the default. */
export function isOn(choices: MicProcessing, flag: MicFlag): boolean {
  return choices[flag] ?? DEFAULTS[flag];
}

/** `choices` with `flag` set to `on`, saving only what differs from the default. */
export function withFlag(choices: MicProcessing, flag: MicFlag, on: boolean): MicProcessing {
  const next: MicProcessing = { ...choices };
  if (on === DEFAULTS[flag]) delete next[flag];
  else next[flag] = on;
  return next;
}

/** Save `choices`; all-default forgets the entry, so a later change of default reaches it. */
export function saveMic(choices: MicProcessing): void {
  micStore.set(Object.keys(choices).length > 0 ? JSON.stringify(choices) : undefined);
}
