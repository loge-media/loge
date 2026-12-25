// Length of a file against the title's, or another file's (docs/player.md §2.7d). Pure: the browser uses it too.

/** How far apart two lengths may be and still count as the same cut. */
const TOLERANCE = 0.1;

/** Whether a file is about as long as expected. Unknown lengths are no reason to doubt it. */
export const sameLength = (ticks: number | null | undefined, expected: number | null | undefined): boolean =>
  !ticks || !expected || Math.abs(ticks - expected) <= expected * TOLERANCE;

/** A trailer, a sample or a service's placeholder clip: less than half the title's length. */
export const isClip = (ticks: number | null | undefined, title: number | null | undefined): boolean =>
  !!ticks && !!title && ticks < title / 2;
