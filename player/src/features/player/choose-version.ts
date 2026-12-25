// Which version to play on this device (docs/player.md). Pure: tests run it under Node.
//
// A file that may be another film (`unsure`) comes last and is only played when the user picks it. Before it come the
// clips a service plays instead of the film, in whatever language. The others in order:
// a version with a preferred audio language (see language.ts), then one that is not clearly too short, then one this
// device decodes as it is (codec and HDR, so the server only has to pass it on), then the picture size: versions up to
// the screen's useful height first, the tallest of those first; then a file on the server before a stream; then the
// server's order.

import type { LastVersion, Version } from "../../../../src/player/contracts.ts";
import { type Caps, decodesVideo, maxHeight } from "../../../../src/player/device-profile.ts";
import { isClip, sameLength } from "../../../../src/player/runtime.ts";
import { languageRank, resolvePrefer } from "./language.ts";

export interface ChoiceInput {
  prefer: readonly string[];
  originalLanguage: string | null;
  caps: Caps;
  /** the title's length */
  runtimeTicks?: number | null;
  /** the version the resume point belongs to */
  last?: LastVersion | null;
}

/** All versions, best first for this device. */
export function rankVersions(versions: readonly Version[], input: ChoiceInput): Version[] {
  const resolved = resolvePrefer(input.prefer, input.originalLanguage);
  const limit = maxHeight(input.caps);
  const fits = (v: Version) => sameLength(v.runtimeTicks, input.runtimeTicks);
  // Being too short only counts against a version once another one is known to have the right length. Lengths become
  // known one by one, when a file is first played, and the title's own may be off: without that rule the version just
  // played would fall behind files nobody has looked into. A longer file is mostly a longer cut, and no worse.
  const proven = versions.some((v) => !v.unsure && v.runtimeTicks !== null && fits(v));
  const tooShort = (v: Version) => proven && !fits(v) && (v.runtimeTicks ?? 0) < (input.runtimeTicks ?? 0);
  const scored = versions.map((v, order) => {
    const h = v.height ?? 0;
    const shown = h <= limit;
    return {
      v,
      order,
      key: [
        v.unsure ? 1 : 0,
        isClip(v.runtimeTicks, input.runtimeTicks) ? 1 : 0,
        languageRank(v, resolved),
        tooShort(v) ? 1 : 0,
        decodesVideo(input.caps, v) ? 0 : 1,
        shown ? 0 : 1,
        // inside the limit the tallest first, above it the smallest first; unknown height counts as fitting but last
        shown ? -h : h,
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

/**
 * The version to resume: the one the resume point belongs to. When this device cannot play its picture as it is, another
 * one that can, but only if it is known to be of the same length and its language is no worse: the right position counts
 * more than sparing the server the work.
 */
function toResume(ranked: readonly Version[], input: ChoiceInput): Version | undefined {
  const last = ranked.find((v) => v.id === input.last?.id);
  const ticks = input.last?.runtimeTicks ?? last?.runtimeTicks;
  if (!last?.videoCodec || !ticks || decodesVideo(input.caps, last)) return last;
  const resolved = resolvePrefer(input.prefer, input.originalLanguage);
  const same = ranked.find(
    (v) =>
      !v.unsure &&
      v.runtimeTicks !== null &&
      sameLength(v.runtimeTicks, ticks) &&
      decodesVideo(input.caps, v) &&
      languageRank(v, resolved) <= languageRank(last, resolved),
  );
  return same ?? last;
}

/**
 * The version to start with: the one the resume point belongs to, else the best. Undefined when there is none, or none
 * that is surely this title.
 */
export function chooseVersion(versions: readonly Version[], input: ChoiceInput): Version | undefined {
  return playOrder(versions, undefined, input)[0];
}

/**
 * The order to try on "play": the wanted one (`?v=`) if it exists, else the one played last, then the ranking. A dead
 * stream version answers `version-unavailable` and the next one is tried, but none that may be another film.
 */
export function playOrder(versions: readonly Version[], want: string | undefined, input: ChoiceInput): Version[] {
  const ranked = rankVersions(versions, input);
  const first = ranked.find((v) => v.id === want) ?? toResume(ranked, input);
  const sure = ranked.filter((v) => v !== first && !v.unsure);
  return first ? [first, ...sure] : sure;
}
