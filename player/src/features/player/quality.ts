// The quality this device asks for (docs/player.md §2.7e): "auto" follows the line, "original" is every file as it is,
// and a number is the most bits per second. Kept per device: the living room and a phone are on different lines.
import { create } from "zustand";
import { heightFor, MAX_BITRATE, QUALITY_STEPS } from "../../../../src/player/device-profile.ts";
import type { Translator } from "../../i18n/translate.ts";
import { formatMbit } from "../../lib/format.ts";
import { readStored, writeStored } from "../../lib/storage.ts";
import { resolutionLabel } from "../item/labels.ts";
import { useLine } from "./line.ts";

export type Quality = "auto" | "original" | (typeof QUALITY_STEPS)[number];

/** From here on the line carries everything a film can need; below, a remux may not get through. */
export const FAST_LINE = 80_000_000;
/** What is left for the film: its busy scenes need more than its average, and the line has other users. */
const SHARE = 0.7;
const LOWEST = 500_000;

/** What a film may need on this line, in bits/s; null = no limit (a fast line, or nobody knows). */
export function budget(line: number | null): number | null {
  if (line === null || line >= FAST_LINE) return null;
  return Math.max(LOWEST, Math.round((line * SHARE) / 100_000) * 100_000);
}

/** The cap for a quality: null = no limit. */
export function capOf(quality: Quality, line: number | null): number | null {
  if (quality === "auto") return budget(line);
  return quality === "original" ? null : quality;
}

export function readQuality(raw: string | null): Quality {
  if (raw === "original") return raw;
  return QUALITY_STEPS.find((s) => String(s) === raw) ?? "auto";
}

const KEY = "loge-player-quality";

export const useQuality = create<{ quality: Quality; set: (quality: Quality) => void }>((set) => ({
  quality: readQuality(readStored(KEY)),
  set: (quality) => {
    writeStored(KEY, quality === "auto" ? null : String(quality));
    set({ quality });
  },
}));

/** The cap "Play" would start with now, for the pages that say which version that is. */
export function useCap(): number | null {
  const quality = useQuality((s) => s.quality);
  const line = useLine((s) => s.bps);
  return capOf(quality, line);
}

/** "720p · 2 Mbit/s": what is sent at most. */
export const stepLabel = (cap: number, tr: Translator): string =>
  `${resolutionLabel(heightFor(cap))} · ${formatMbit(cap, tr)}`;

/** The cap for "lower quality": the best step the line carries, or else the next one below what the stream needs now. */
export function lowerStep(current: number, needs: number | null, line: number | null): number | null {
  const now = Math.min(needs ?? current, current, MAX_BITRATE);
  const below = QUALITY_STEPS.filter((s) => s < now * 0.8);
  const fits = line === null ? undefined : below.find((s) => s <= line * SHARE);
  return fits ?? (line === null ? below[0] : below.at(-1)) ?? null;
}
