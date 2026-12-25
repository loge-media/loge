// The watch page's decisions that need no DOM: where to start, which versions to try, how a subtitle switch is done,
// what a playback report says and where Back leads. Pure: tests run it under Node.
import type { ItemDetail, PlayResponse, ProgressRequest, Version } from "../../../../src/player/contracts.ts";
import { sameLength } from "../../../../src/player/runtime.ts";
import { type ChoiceInput, playOrder } from "./choose-version.ts";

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

/**
 * Whether a resume point can be used in this file: it is the version it was made in, or one of about that length. When
 * nobody knows which version that was, the title's own length has to do.
 */
export function resumeFits(
  item: Pick<ItemDetail, "lastVersion" | "runtimeTicks">,
  versionId: string,
  runtimeTicks: number | null,
): boolean {
  if (item.lastVersion?.id === versionId) return true;
  return sameLength(runtimeTicks, item.lastVersion?.runtimeTicks ?? item.runtimeTicks);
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

/** A playback report for Jellyfin, with the subtitle that is actually on screen. */
export function progressBody(
  event: ProgressRequest["event"],
  play: Pick<PlayResponse, "mediaSourceId" | "playSessionId" | "method" | "audioIndex">,
  positionSeconds: number,
  isPaused: boolean,
  subtitleIndex: number,
  clip = false,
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
    ...(clip ? { clip } : {}),
  };
}

/**
 * Back and Stop: the previous page when the app itself navigated to the player, else the title's own page (a player
 * opened from a link or a new tab must not leave the app).
 */
export function backTarget(canGoBack: boolean, itemId: string): { kind: "history" } | { kind: "item"; id: string } {
  return canGoBack ? { kind: "history" } : { kind: "item", id: itemId };
}
