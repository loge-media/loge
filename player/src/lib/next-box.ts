// Where an arrow key leads from one box to the next, in rows or a grid. Pure: tests run it under Node.

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const ARROWS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"] as const;
export type Arrow = (typeof ARROWS)[number];
export const isArrow = (key: string): key is Arrow => (ARROWS as readonly string[]).includes(key);

/** Neighbours touch, or overlap by a rounded pixel. */
const TOUCH = 2;

/** Which box is next in that direction; -1 when there is none. */
export function nextBox(from: Box, boxes: readonly Box[], key: Arrow): number {
  return key === "ArrowUp" || key === "ArrowDown"
    ? nextRow(from, boxes, key === "ArrowDown")
    : beside(from, boxes, key === "ArrowRight");
}

const least = (all: readonly number[], of: (i: number) => number): number =>
  all.reduce((best, i) => (best < 0 || of(i) < of(best) ? i : best), -1);

/** Whether they share some height, as what stands in one row does. */
const level = (a: Box, b: Box) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0;

/** The nearest row, however short it is, and in it the nearest column. */
function nextRow(from: Box, boxes: readonly Box[], down: boolean): number {
  const away = (b: Box) => (down ? b.top - from.bottom : from.top - b.bottom);
  const ahead = [...boxes.keys()].filter((i) => away(boxes[i] as Box) >= -TOUCH);
  const nearest = boxes[least(ahead, (i) => away(boxes[i] as Box))];
  if (!nearest) return -1;
  return least(
    ahead.filter((i) => level(boxes[i] as Box, nearest)),
    (i) => Math.abs((boxes[i] as Box).left + (boxes[i] as Box).right - from.left - from.right),
  );
}

/** Only what is beside it: the end of a row is an end. */
function beside(from: Box, boxes: readonly Box[], right: boolean): number {
  const away = (b: Box) => (right ? b.left - from.right : from.left - b.right);
  return least(
    [...boxes.keys()].filter((i) => level(boxes[i] as Box, from) && away(boxes[i] as Box) >= -TOUCH),
    (i) => Math.max(0, away(boxes[i] as Box)) * 4 + Math.abs((boxes[i] as Box).top - from.top),
  );
}
