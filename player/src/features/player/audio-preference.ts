// This device's own first audio language ("original" or a code from the household's list), or null to follow the
// household. A living-room screen can run one language while a phone stays on another.
import { create } from "zustand";
import { readStored, writeStored } from "../../lib/storage.ts";
import { withDeviceChoice } from "./language.ts";

const KEY = "loge-player-audio";

function read(): string | null {
  const v = readStored(KEY);
  return v && /^(original|[a-z]{2})$/.test(v) ? v : null;
}

export const useAudioPreference = create<{ choice: string | null; set: (choice: string | null) => void }>((set) => ({
  choice: read(),
  set: (choice) => {
    writeStored(KEY, choice);
    set({ choice });
  },
}));

/** The list the language rules use: the household's, with this device's choice first. */
export function usePrefer(household: readonly string[]): string[] {
  const choice = useAudioPreference((s) => s.choice);
  return withDeviceChoice(household, choice);
}

/** The choices offered in the user menu: "original" and every listed language, once each. */
export function audioChoices(household: readonly string[]): string[] {
  return ["original", ...household.filter((l) => l !== "original")];
}
