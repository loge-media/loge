// What a title starts with: the languages somebody picked for it on its page or in the player (title-choice.ts), then
// the rules in language.ts. Also what the page may offer before the start (docs/player.md §2.8). A pick is a language and
// not a track, so that it fits the next episode and another file, too. Pure: tests run it under Node.
import type { Track, Version } from "../../../../src/player/contracts.ts";
import { type ChoiceInput, chooseVersion } from "./choose-version.ts";
import {
  audioLanguage,
  pickAudio,
  pickSubtitle,
  readLanguages,
  resolvePrefer,
  spokenLanguages,
  versionLanguages,
  withDeviceChoice,
} from "./language.ts";
import { sameSubtitle, type Tracks } from "./session.ts";

/** A subtitle to look for; null = none at all. */
export type SubtitleWish = Pick<Track, "language" | "isForced"> | null;

/** What was picked for one title. What is not in it follows the rules. */
export interface TitleChoice {
  audio?: string;
  subtitle?: SubtitleWish;
}

export interface StartInput {
  /** the household's languages, with this device's own first */
  prefer: readonly string[];
  originalLanguage: string | null;
  choice: TitleChoice;
  /** Go on in these languages, whatever was picked. */
  keep?: Tracks | undefined;
}

type Streams = Pick<Version, "audio" | "subtitles">;

/** The language list for choosing a version and its audio: what was picked for the title comes first. */
export const preferFor = (prefer: readonly string[], choice: TitleChoice): string[] =>
  withDeviceChoice(prefer, choice.audio ?? null);

/** The audio track to ask for; null keeps the file's own, or nobody knows the tracks yet. */
export function startAudio(audio: readonly Track[], { prefer, originalLanguage, choice, keep }: StartInput) {
  const resolved = resolvePrefer(preferFor(prefer, choice), originalLanguage);
  return pickAudio(audio, keep?.audio ? [keep.audio, ...resolved] : resolved);
}

/** The picked subtitle in this file: -1 for none, null when nothing was picked or the file has none like it. */
export function wishedSubtitle(subtitles: readonly Track[], wish: SubtitleWish | undefined): number | null {
  if (wish === undefined) return null;
  return sameSubtitle(subtitles, wish && { ...wish, isText: true });
}

/**
 * The subtitle to ask for, -1 for none. The rules see the household's languages without the picked audio: who listens to
 * the original for once does not read that language all the same.
 */
export function startSubtitle(v: Streams, audioIndex: number | null, { prefer, choice, keep }: StartInput): number {
  return (
    (keep ? sameSubtitle(v.subtitles, keep.subtitle) : null) ??
    wishedSubtitle(v.subtitles, choice.subtitle) ??
    pickSubtitle(v.audio, v.subtitles, audioIndex, prefer)
  );
}

// ------------------------------------------------------------------ what the page shows

/** Who says which languages a version has: its tracks, only its name, or nobody before it is opened. */
export type Source = "tracks" | "name" | "nobody";

export function sourceOf(v: Pick<Version, "audio" | "subtitles" | "languages">): Source {
  if (v.audio.length || v.subtitles.length) return "tracks";
  return v.languages.length ? "name" : "nobody";
}

export interface AudioOffer {
  source: Source;
  /** What it starts with; null when nobody can name it. */
  current: string | null;
  /** In this version. With `source: "nobody"` the household's languages, as wishes. */
  here: string[];
  /** Only in another version, and in which one it would play. */
  elsewhere: { language: string; version: Version }[];
}

/** What else decides between the versions. */
export type Ranking = Omit<ChoiceInput, "prefer" | "originalLanguage" | "picked">;

export function offerAudio(v: Version, versions: readonly Version[], input: StartInput, ranking?: Ranking): AudioOffer {
  const { prefer, originalLanguage, choice } = input;
  const source = sourceOf(v);
  const resolved = resolvePrefer(preferFor(prefer, choice), originalLanguage);
  const names = source === "tracks" ? spokenLanguages(v.audio) : versionLanguages(v);
  const here = source === "nobody" ? resolved : names;
  const current =
    source === "tracks"
      ? audioLanguage(v.audio, startAudio(v.audio, input))
      : (resolved.find((l) => here.includes(l)) ?? (here.length === 1 ? (here[0] ?? null) : null));
  const elsewhere: AudioOffer["elsewhere"] = [];
  for (const language of ranking ? new Set(versions.filter((x) => !x.unsure).flatMap(versionLanguages)) : []) {
    if (here.includes(language)) continue;
    const version = chooseVersion(versions, {
      ...(ranking as Ranking),
      prefer: preferFor(prefer, { audio: language }),
      originalLanguage,
      picked: language,
    });
    if (version && version.id !== v.id && versionLanguages(version).includes(language))
      elsewhere.push({ language, version });
  }
  return { source, current, here, elsewhere };
}

export interface SubtitleOption {
  language: string | null;
  isForced: boolean;
  /** An image: the server has to draw it into the picture. */
  burnIn: boolean;
}

export interface SubtitleOffer {
  /** false: the options are wishes, nobody knows yet what the file has. */
  known: boolean;
  /** null = none, "auto" = as the rules say once the file is open */
  current: SubtitleWish | "auto";
  options: SubtitleOption[];
}

export function offerSubtitles(v: Version, input: StartInput): SubtitleOffer {
  const wish = input.choice.subtitle;
  if (sourceOf(v) !== "tracks") {
    const wishes: SubtitleOption[] = readLanguages(input.prefer).map((language) => ({
      language,
      isForced: false,
      burnIn: false,
    }));
    if (wish && !wishes.some((o) => sameWish(o, wish))) wishes.push({ ...wish, burnIn: false });
    return { known: false, current: wish === undefined ? "auto" : wish, options: wishes };
  }
  const index = startSubtitle(v, startAudio(v.audio, input), input);
  const options: SubtitleOption[] = [];
  for (const s of v.subtitles) {
    const same = options.find((o) => sameWish(o, s));
    if (!same) options.push({ language: s.language, isForced: s.isForced, burnIn: !s.isText });
    else if (s.isText) same.burnIn = false;
  }
  return { known: true, current: v.subtitles.find((s) => s.index === index) ?? null, options };
}

export const sameWish = (a: SubtitleWish, b: SubtitleWish): boolean =>
  a === b || (!!a && !!b && a.language === b.language && a.isForced === b.isForced);

// ------------------------------------------------------------------ picking

/** The choice with another audio language; `usual`: what starts without one, which needs no note. */
export function withAudio({ audio: _, ...rest }: TitleChoice, language: string, usual: string | null): TitleChoice {
  return language === usual ? rest : { ...rest, audio: language };
}

/** The same for the subtitle. */
export function withSubtitle(
  { subtitle: _, ...rest }: TitleChoice,
  wish: SubtitleWish,
  usual: SubtitleWish | undefined,
): TitleChoice {
  if (usual !== undefined && sameWish(wish, usual)) return rest;
  return { ...rest, subtitle: wish && { language: wish.language, isForced: wish.isForced } };
}

/**
 * The choice after somebody took another version of a film: a language it lacks is not wanted any more, or "Resume" would
 * leave that version again. `spoken` is empty when nobody knows.
 */
export function afterVersion(choice: TitleChoice, spoken: readonly string[]): TitleChoice {
  const { audio, ...rest } = choice;
  return audio && spoken.length > 0 && !spoken.includes(audio) ? rest : choice;
}

/**
 * The choice after a switch in the running film. A track that its language does not lead to again (a commentary, the
 * second one of a language) is for this film only.
 */
export function afterAudioSwitch(audio: readonly Track[], index: number, input: StartInput): TitleChoice {
  const language = audio.find((a) => a.index === index)?.language;
  if (!language || pickAudio(audio, [language]) !== index) return input.choice;
  return withAudio(input.choice, language, resolvePrefer(input.prefer, input.originalLanguage)[0] ?? null);
}

export function afterSubtitleSwitch(v: Streams, audioIndex: number | null, index: number, input: StartInput) {
  const wish = v.subtitles.find((s) => s.index === index) ?? null;
  if (wishedSubtitle(v.subtitles, wish) !== index) return input.choice;
  const usual = pickSubtitle(v.audio, v.subtitles, audioIndex, input.prefer);
  return withSubtitle(input.choice, wish, v.subtitles.find((s) => s.index === usual) ?? null);
}
