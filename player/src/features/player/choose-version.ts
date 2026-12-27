// Which version to play on this device (docs/player.md). Pure: tests run it under Node.
//
// A file that may be another film (`unsure`) comes last and is only played when the user picks it. Before it come the
// clips a service plays instead of the film, in whatever language. The others in order:
// a version with a preferred audio language (see language.ts), then one the debrid service does not have to fetch first,
// then one that is not clearly too short, then one this
// device decodes as it is (codec and HDR, so the server only has to pass it on), then the picture size: versions up to
// the screen's useful height first, the tallest of those first; then a file on the server before a stream; then the
// server's order.
//
// On a slow line, or with a lower quality picked, there is a cap (`maxBitrate`). After the language and the length then
// comes a file that is ready: its data rate is within the cap and this device decodes it. Among those the tallest first,
// so a small 1080p file wins over a big 720p one that would not get through. When there is none, the server has to make
// one smaller, and the one that is least work goes first.

import type { LastVersion, Version } from "../../../../src/player/contracts.ts";
import { type Caps, decodesVideo, heightFor, maxHeight } from "../../../../src/player/device-profile.ts";
import { isClip, sameLength } from "../../../../src/player/runtime.ts";
import { codecInName } from "../../../../src/player/stream-names.ts";
import { languageRank, resolvePrefer, versionLanguages } from "./language.ts";

export interface ChoiceInput {
  prefer: readonly string[];
  originalLanguage: string | null;
  caps: Caps;
  /** the title's length */
  runtimeTicks?: number | null;
  /** the version the resume point belongs to */
  last?: LastVersion | null;
  /** the audio language picked for this title, which `prefer` starts with then */
  picked?: string | undefined;
  /** what the stream may need at most, bits/s; null = no limit */
  maxBitrate?: number | null | undefined;
}

/** 0: goes through and plays as it is. 1: goes through, but nobody knows its codec yet. 2: the server has to convert it. */
export function readiness(v: Version, caps: Caps, maxBitrate: number | null): 0 | 1 | 2 {
  if (maxBitrate !== null && (v.bitrate === null || v.bitrate > maxBitrate)) return 2;
  const videoCodec = v.videoCodec ?? codecInName(v.name);
  if (!videoCodec) return 1;
  return decodesVideo(caps, { ...v, videoCodec }) ? 0 : 2;
}

/** With a cap: the ready ones, the tallest first; then what is the least work to convert. */
function cappedKey(v: Version, caps: Caps, cap: number): number[] {
  const ready = readiness(v, caps, cap);
  const h = v.height ?? 0;
  const local = v.origin === "local" ? 0 : 1;
  if (ready < 2) {
    const shown = h <= maxHeight(caps);
    return [ready, shown ? 0 : 1, shown ? -h : h, local, 0];
  }
  // Tone mapping HDR and decoding 4K cost the server the most; one shorter than what it makes would lose picture.
  const target = heightFor(cap);
  return [ready, v.hdr ? 1 : 0, h >= target ? h : 10_000 - h, local, v.bitrate ?? Number.MAX_SAFE_INTEGER];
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
        v.ready === false ? 1 : 0,
        tooShort(v) ? 1 : 0,
        ...(input.maxBitrate
          ? cappedKey(v, input.caps, input.maxBitrate)
          : [
              decodesVideo(input.caps, v) ? 0 : 1,
              shown ? 0 : 1,
              // inside the limit the tallest first, above it the smallest first; unknown height counts as fitting but last
              shown ? -h : h,
              v.origin === "local" ? 0 : 1,
            ]),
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
 * The version to resume: the one the resume point belongs to. When this device cannot play its picture as it is, or it is
 * too big for the cap, another one that can and is not, but only if it is known to be of the same length and its language
 * is no worse: the right position counts more than sparing the server the work.
 *
 * One that lacks the language picked for this title gives way to one that has it, of the same length if there is one.
 */
function toResume(ranked: readonly Version[], input: ChoiceInput): Version | undefined {
  const last = ranked.find((v) => v.id === input.last?.id);
  const ticks = input.last?.runtimeTicks ?? last?.runtimeTicks;
  const { picked } = input;
  if (last && picked && !speaks(last, picked)) {
    const speaking = ranked.filter(
      (v) => !v.unsure && !isClip(v.runtimeTicks, input.runtimeTicks) && versionLanguages(v).includes(picked),
    );
    const long = speaking.filter((v) => ticks && v.runtimeTicks !== null && sameLength(v.runtimeTicks, ticks));
    const other = long[0] ?? speaking[0];
    if (other) return other;
  }
  const plays = (v: Version) => decodesVideo(input.caps, v) && readiness(v, input.caps, input.maxBitrate ?? null) === 0;
  if (!last?.videoCodec || !ticks || plays(last)) return last;
  const resolved = resolvePrefer(input.prefer, input.originalLanguage);
  const same = ranked.find(
    (v) =>
      !v.unsure &&
      v.runtimeTicks !== null &&
      sameLength(v.runtimeTicks, ticks) &&
      plays(v) &&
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

/** What is running when the quality changes, or when something smaller is looked for. */
export interface Running {
  versionId: string;
  /** the audio language on, if known */
  audio: string | null;
  /** the version the user picked by hand, if any */
  picked?: string | undefined;
}

/**
 * The versions to try when another quality is picked, the running one last. A version the user picked stays: the server
 * makes it smaller. Otherwise the best one for the new cap, as at the start of the film, but in the language that is on;
 * when none is ready for a lower cap, the running one is converted rather than another one of unknown length.
 */
export function forQuality(versions: readonly Version[], now: Running, input: ChoiceInput): Version[] {
  const running = versions.filter((v) => v.id === now.versionId);
  const picked = versions.find((v) => v.id === now.picked);
  if (picked) return picked.id === now.versionId ? running : [picked, ...running];
  const cap = input.maxBitrate ?? null;
  const spoken = versions.filter((v) => !v.unsure && speaks(v, now.audio));
  const best = rankVersions(spoken, input)[0];
  if (!best || best.id === now.versionId) return running;
  if (cap !== null && readiness(best, input.caps, cap) === 2) return running;
  return [best, ...running];
}

const speaks = (v: Version, language: string | null): boolean => {
  const all = versionLanguages(v);
  return language === null || all.length === 0 || all.includes(language);
};

/**
 * A ready version that needs less than the running one: at most `below` bits/s, played as it is, in a language that is
 * no worse. For a line, a source or a server that cannot do more.
 */
export function smallerVersion(
  versions: readonly Version[],
  now: Running,
  below: number,
  input: ChoiceInput,
): Version | undefined {
  const resolved = resolvePrefer(input.prefer, input.originalLanguage);
  const running = versions.find((v) => v.id === now.versionId);
  const worst = running ? languageRank(running, resolved) : Number.POSITIVE_INFINITY;
  const others = versions.filter(
    (v) =>
      v.id !== now.versionId &&
      !v.unsure &&
      !isClip(v.runtimeTicks, input.runtimeTicks) &&
      languageRank(v, resolved) <= worst &&
      readiness(v, input.caps, below) < 2,
  );
  return rankVersions(others, { ...input, maxBitrate: below })[0];
}
