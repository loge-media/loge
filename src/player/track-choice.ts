// Audio and subtitle choice (docs/player.md §2.8, §0.3 D9). Pure: tests run it under Node.
//
// `prefer` is the household's list from the settings (`language.audio`), possibly with this device's own first
// choice put in front: two-letter codes and "original", the title's own language as Jellyfin reports it.
//  - Audio: the first preferred language a version has. "original" resolves to the item's `originalLanguage` and is
//    skipped when that is unknown (a stream without track data then falls to the next listed language).
//  - Subtitles: none when the chosen audio is in a language the household listed by name; otherwise the first listed
//    language that has a text track. "original" in the list says which audio to play, not which language people
//    read, so it does not count here: with [original, en], a Japanese original gets English subtitles.
//  - Forced subtitles (signs, foreign-language bits) for the audio language when nothing else is on.
import type { Track, Version } from "./contracts.ts";

/** Where in `prefer` "the title's own language" sits. */
export const ORIGINAL = "original";

/** The preference list with "original" replaced by the title's language (dropped when unknown), without repeats. */
export function resolvePrefer(prefer: readonly string[], originalLanguage: string | null): string[] {
  const out: string[] = [];
  for (const p of prefer) {
    const code = p === ORIGINAL ? originalLanguage : p;
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}

/** The languages the household reads: the named codes in `prefer`, not "original". */
export function readLanguages(prefer: readonly string[]): string[] {
  return prefer.filter((p) => p !== ORIGINAL);
}

/** `prefer` with this device's own choice first, or unchanged when the device follows the household. */
export function withDeviceChoice(prefer: readonly string[], device: string | null): string[] {
  if (!device) return [...prefer];
  return [device, ...prefer.filter((p) => p !== device)];
}

/**
 * A version's audio languages: from its tracks, or from its name when the tracks are not known yet. One that only a
 * commentary has does not count: nobody watches a film in it, and `pickAudio` does not take it.
 */
export function versionLanguages(v: Pick<Version, "audio" | "languages">): string[] {
  return v.audio.some((a) => a.language) ? spokenLanguages(v.audio) : [...new Set(v.languages)];
}

/**
 * How well a version's audio fits `resolved` (from `resolvePrefer`): the index of the first preferred language it
 * has; `resolved.length` when it names no language; one more when it names only others.
 */
export function languageRank(v: Pick<Version, "audio" | "languages">, resolved: readonly string[]): number {
  const langs = versionLanguages(v);
  if (langs.length === 0) return resolved.length;
  const i = resolved.findIndex((l) => langs.includes(l));
  return i < 0 ? resolved.length + 1 : i;
}

const COMMENTARY = /commentary|kommentar/i;

/** The languages spoken in a file, without those that only a commentary has. */
export function spokenLanguages(audio: readonly Track[]): string[] {
  const languages = audio.filter((a) => !COMMENTARY.test(a.title ?? "")).map((a) => a.language);
  return [...new Set(languages.filter((l): l is string => Boolean(l)))];
}

/** The audio track to ask for: the first in the preferred languages, or null to keep the version's default. */
export function pickAudio(audio: readonly Track[], resolved: readonly string[]): number | null {
  for (const lang of resolved) {
    const tracks = audio.filter((a) => a.language === lang && !COMMENTARY.test(a.title ?? ""));
    const t = tracks.find((a) => a.isDefault) ?? tracks[0];
    if (t) return t.index;
  }
  return null;
}

/** The language of the track that plays: the chosen one, else the default, else the first. */
export function audioLanguage(audio: readonly Track[], audioIndex: number | null): string | null {
  const a = audio.find((t) => t.index === audioIndex) ?? audio.find((t) => t.isDefault) ?? audio[0];
  return a?.language ?? null;
}

/** The subtitle track to ask for, -1 for none (see the rules at the top). */
export function pickSubtitle(
  audio: readonly Track[],
  subtitles: readonly Track[],
  audioIndex: number | null,
  prefer: readonly string[],
): number {
  const spoken = audioLanguage(audio, audioIndex);
  const read = readLanguages(prefer);
  const text = subtitles.filter((s) => s.isText);
  if (!spoken || !read.includes(spoken)) {
    for (const lang of read) {
      const s = text.find((t) => t.language === lang && !t.isForced);
      if (s) return s.index;
    }
  }
  if (spoken) {
    const forced = text.find((t) => t.language === spoken && t.isForced);
    if (forced) return forced.index;
  }
  return -1;
}

/** Audio and subtitles for a version in one go. */
export function pickTracks(
  v: Pick<Version, "audio" | "subtitles">,
  prefer: readonly string[],
  originalLanguage: string | null,
): { audioIndex: number | null; subtitleIndex: number } {
  const audioIndex = pickAudio(v.audio, resolvePrefer(prefer, originalLanguage));
  return { audioIndex, subtitleIndex: pickSubtitle(v.audio, v.subtitles, audioIndex, prefer) };
}

/** For somebody who asks for subtitles: the first in a language the household reads, else the first there is. */
export function suggestSubtitle(subtitles: readonly Track[], prefer: readonly string[]): number | null {
  const whole = subtitles.filter((s) => !s.isForced);
  for (const lang of readLanguages(prefer)) {
    const own = whole.filter((s) => s.language === lang);
    const s = own.find((x) => x.isText) ?? own[0];
    if (s) return s.index;
  }
  return (whole[0] ?? subtitles[0])?.index ?? null;
}
