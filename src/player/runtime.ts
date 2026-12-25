// Length of a file against the title's, or another file's (docs/player.md §2.7d). Pure: the browser uses it too.

const MINUTE = 600_000_000;
/** How far apart two lengths may be and still count as the same cut: a tenth, and for short episodes 3 minutes. */
const TOLERANCE = 0.1;
const TOLERANCE_MIN = 3 * MINUTE;
/** No placeholder a service plays is as long as this; an episode whose length in Jellyfin is wrong mostly is. */
const CLIP_MAX = 10 * MINUTE;

/** Whether a file is about as long as expected. Unknown lengths are no reason to doubt it. */
export const sameLength = (ticks: number | null | undefined, expected: number | null | undefined): boolean =>
  !ticks || !expected || Math.abs(ticks - expected) <= Math.max(expected * TOLERANCE, TOLERANCE_MIN);

/** A trailer, a sample or a service's placeholder clip: under 10 minutes and less than half the title's length. */
export const isClip = (ticks: number | null | undefined, title: number | null | undefined): boolean =>
  !!ticks && !!title && ticks < CLIP_MAX && ticks < title / 2;
