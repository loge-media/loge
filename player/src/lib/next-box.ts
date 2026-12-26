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
  let best = -1;
  let least = Number.POSITIVE_INFINITY;
  boxes.forEach((to, i) => {
    let away: number;
    let aside: number;
    if (key === "ArrowUp" || key === "ArrowDown") {
      away = key === "ArrowDown" ? to.top - from.bottom : from.top - to.bottom;
      aside = Math.abs(to.left + to.right - from.left - from.right) / 2;
    } else {
      // only what is beside it: the end of a row is an end
      if (Math.min(to.bottom, from.bottom) - Math.max(to.top, from.top) <= 0) return;
      away = key === "ArrowRight" ? to.left - from.right : from.left - to.right;
      aside = Math.abs(to.top - from.top);
    }
    if (away < -TOUCH) return;
    // The nearest row first, in it the nearest column.
    const far = Math.max(0, away) * 4 + aside;
    if (far < least) {
      least = far;
      best = i;
    }
  });
  return best;
}
