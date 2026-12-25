// Which version to play on this device (docs/player.md). Pure: tests run it under Node.
//
// A file that may be another film (`unsure`) comes last and is only played when the user picks it. The others in order:
// a version with a preferred audio language (see language.ts), then one this device decodes as it is
// (codec and HDR, so the server only has to pass it on), then the picture size: versions up to the screen's useful
// height first, the tallest of those first; then a file on the server before a stream; then the server's order.

import type { Version } from "../../../../src/player/contracts.ts";
import { type Caps, decodesVideo, maxHeight } from "../../../../src/player/device-profile.ts";
import { languageRank, resolvePrefer } from "./language.ts";

export interface ChoiceInput {
  prefer: readonly string[];
  originalLanguage: string | null;
  caps: Caps;
}

/** All versions, best first for this device. */
export function rankVersions(versions: readonly Version[], input: ChoiceInput): Version[] {
  const resolved = resolvePrefer(input.prefer, input.originalLanguage);
  const limit = maxHeight(input.caps);
  const scored = versions.map((v, order) => {
    const h = v.height ?? 0;
    const fits = h <= limit;
    return {
      v,
      order,
      key: [
        v.unsure ? 1 : 0,
        languageRank(v, resolved),
        decodesVideo(input.caps, v) ? 0 : 1,
        fits ? 0 : 1,
        // inside the limit the tallest first, above it the smallest first; unknown height counts as fitting but last
        fits ? -h : h,
        v.origin === "local" ? 0 : 1,
      ],
    };
  });
  scored.sort((a, b) => {
    for (let i = 0; i < a.key.length; i++) {
      const d = (a.key[i] ?? 0) - (b.key[i] ?? 0);
      if (d !== 0) return d;
    }
    return a.order - b.order;
  });
  return scored.map((s) => s.v);
}

/** The version to start with, or undefined when there is none, or none that is surely this title. */
export function chooseVersion(versions: readonly Version[], input: ChoiceInput): Version | undefined {
  return rankVersions(versions, input).find((v) => !v.unsure);
}

/**
 * The order to try on "play": the wanted one (`?v=`) if it exists, then the ranking. A dead stream version answers
 * `version-unavailable` and the next one is tried, but none that may be another film.
 */
export function playOrder(versions: readonly Version[], want: string | undefined, input: ChoiceInput): Version[] {
  const ranked = rankVersions(versions, input);
  const first = ranked.find((v) => v.id === want);
  const sure = ranked.filter((v) => v !== first && !v.unsure);
  return first ? [first, ...sure] : sure;
}
