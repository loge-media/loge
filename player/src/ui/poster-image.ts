// Which picture a poster card shows. One place, so that a cover loaded ahead is the very one the card asks for later.
import { sized, srcSet } from "../lib/image.ts";

export const posterImage = (poster: string | null) => ({
  src: sized(poster, 360),
  srcSet: srcSet(poster, [240, 360, 480]),
  // on a phone three or so stand next to each other: a bigger one is only slower
  sizes: "(max-width: 480px) 30vw, 176px",
});

const MOST = 24;

/** How many covers the first screen of a list has: the measures of `PosterGrid`, rounded up. */
export function firstScreen(width: number, height: number): number {
  const column = Math.min(168, Math.max(104, width * 0.28)) + 12;
  const rows = Math.ceil(Math.max(0, height - 180) / (column * 1.5 + 60));
  return Math.min(MOST, Math.max(1, Math.floor(width / column)) * Math.max(1, rows));
}
