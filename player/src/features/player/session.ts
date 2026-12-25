// The watch page's decisions that need no DOM: where to start, which versions to try, how a subtitle switch is done,
// what a playback report says and where Back leads. Pure: tests run it under Node.
import type { ItemDetail, PlayResponse, ProgressRequest, Track, Version } from "../../../../src/player/contracts.ts";
import { sameLength } from "../../../../src/player/runtime.ts";
import { type ChoiceInput, playOrder } from "./choose-version.ts";
import { audioLanguage } from "./language.ts";

/** Jellyfin's ticks per second. */
export const TICKS = 10_000_000;
/** Versions to try before giving up when one after the other answers `version-unavailable`. */
export const MAX_TRIES = 3;
/** A resume point past this share counts as finished: start from the beginning. */
export const RESUME_LIMIT = 0.95;

/** Where a title starts: its resume point, unless asked to start over or it is (nearly) finished. */
export function resumeSeconds(
  item: Pick<ItemDetail, "resumeTicks" | "progress">,
  restart: boolean | undefined,
): number {
  if (restart || !item.resumeTicks || item.progress == null || item.progress >= RESUME_LIMIT) return 0;
  return item.resumeTicks / TICKS;
}

/** Where a version was left while the player is open, or the title when it was opened. */
export interface Spot {
  versionId: string | null;
  runtimeTicks: number | null;
  seconds: number;
}

/** The resume point. When nobody knows which version it is from, the title's own length has to do. */
export function resumeSpot(
  item: Pick<ItemDetail, "resumeTicks" | "progress" | "lastVersion" | "runtimeTicks">,
  restart: boolean | undefined,
): Spot {
  return {
    versionId: item.lastVersion?.id ?? null,
    runtimeTicks: item.lastVersion?.runtimeTicks ?? item.runtimeTicks,
    seconds: resumeSeconds(item, restart),
  };
}

/**
 * Where a version starts: where `from` is (what ran before, or the resume point) if it is the same version or one of
 * about that length. Otherwise where this one was left, or one as long as it (`left`, the latest last), and at the
 * beginning if there is none.
 */
export function secondsFor(next: Pick<Spot, "versionId" | "runtimeTicks">, from: Spot, left: readonly Spot[]): number {
  if (next.versionId === from.versionId || sameLength(next.runtimeTicks, from.runtimeTicks)) return from.seconds;
  const spot =
    left.findLast((s) => s.versionId === next.versionId) ??
    left.findLast((s) => sameLength(next.runtimeTicks, s.runtimeTicks));
  return spot?.seconds ?? 0;
}

/**
 * Whether a file of another length than the one the resume point is from has only just begun. Jellyfin keeps one
 * position per title and drops it for a position in the first 5 %: a look into the other file would erase it.
 */
export function justBegun(otherLength: boolean, seconds: number, runtimeTicks: number | null): boolean {
  return otherLength && !!runtimeTicks && seconds * TICKS < runtimeTicks * 0.05;
}

/**
 * The versions to ask for, in order. Only the first start may move on to another version when one answers
 * `version-unavailable`; an explicit switch (audio, subtitles, version, quality) asks for exactly that version, so it
 * never silently plays one the user did not pick.
 */
export function versionsToTry(
  versions: readonly Version[],
  want: string | undefined,
  input: ChoiceInput,
  explicit: boolean,
): Version[] {
  if (explicit) {
    const v = versions.find((x) => x.id === want);
    return v ? [v] : [];
  }
  return playOrder(versions, want, input).slice(0, MAX_TRIES);
}

/**
 * How to go from the subtitle on screen (`shown`) to `next` in the running stream: `none`, `track` (toggle the
 * `<track>` elements, no request at all) or `restart` (open the stream again at the current position).
 * An image track (PGS) is burned into the picture by the server, so switching to one, and away from one the stream
 * was opened with, needs a new stream.
 */
export function subtitleSwitch(
  play: Pick<PlayResponse, "subtitles" | "subtitleIndex">,
  shown: number,
  next: number,
): "none" | "track" | "restart" {
  if (next === shown) return "none";
  const burned = play.subtitleIndex !== -1 && !play.subtitles.find((s) => s.index === play.subtitleIndex)?.url;
  if (burned) return "restart";
  if (next === -1) return "track";
  return play.subtitles.find((s) => s.index === next)?.url ? "track" : "restart";
}

/** The audio language and the subtitle that are on, for going on with them in another file. */
export interface Tracks {
  audio: string | null;
  /** null = no subtitle */
  subtitle: Pick<Track, "language" | "isForced" | "isText"> | null;
}

/** The same subtitle in another file: -1 when none is on, null when the file has none like it (or does not say yet). */
export function sameSubtitle(subtitles: readonly Track[], was: Tracks["subtitle"]): number | null {
  if (!was) return -1;
  const same = subtitles.filter((s) => s.language === was.language && s.isForced === was.isForced);
  return (same.find((s) => s.isText === was.isText) ?? same[0])?.index ?? null;
}

/** Whether a file that was opened goes on in the same languages. */
export function keepsTracks(
  play: Pick<PlayResponse, "audio" | "audioIndex" | "subtitles" | "subtitleIndex">,
  was: Tracks,
): boolean {
  if (was.audio !== null && audioLanguage(play.audio, play.audioIndex) !== was.audio) return false;
  return play.subtitleIndex === sameSubtitle(play.subtitles, was.subtitle);
}

/** A playback report for Jellyfin, with the subtitle that is actually on screen. */
export function progressBody(
  event: ProgressRequest["event"],
  play: Pick<PlayResponse, "mediaSourceId" | "playSessionId" | "method" | "audioIndex">,
  positionSeconds: number,
  isPaused: boolean,
  subtitleIndex: number,
  silent = false,
): ProgressRequest {
  return {
    event,
    mediaSourceId: play.mediaSourceId,
    playSessionId: play.playSessionId,
    positionTicks: Math.max(0, Math.round(positionSeconds * TICKS)),
    isPaused,
    method: play.method,
    audioIndex: play.audioIndex,
    subtitleIndex,
    ...(silent ? { silent } : {}),
  };
}

/**
 * Back and Stop: the previous page when the app itself navigated to the player, else the title's own page (a player
 * opened from a link or a new tab must not leave the app).
 */
export function backTarget(canGoBack: boolean, itemId: string): { kind: "history" } | { kind: "item"; id: string } {
  return canGoBack ? { kind: "history" } : { kind: "item", id: itemId };
}
