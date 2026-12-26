// The arrows of a keyboard or a television's remote between links and buttons that lie in rows or a grid.
import { type Arrow, nextBox } from "./next-box.ts";

const TARGETS = "a[href], button:not([disabled])";
const targets = (within: HTMLElement): HTMLElement[] =>
  [...within.querySelectorAll<HTMLElement>(TARGETS)].filter((x) => x.offsetParent);

function focus(to: HTMLElement): void {
  to.focus({ preventScroll: true });
  to.scrollIntoView({ block: "nearest" });
}

/** The first link or button; false when there is none. */
export function focusFirst(within: HTMLElement | null): boolean {
  const [first] = within ? targets(within) : [];
  if (first) focus(first);
  return first !== undefined;
}

/** Moves the focus; false when nothing lies in that direction. */
export function arrowFocus(within: HTMLElement, key: Arrow): boolean {
  const all = targets(within);
  const from = document.activeElement;
  if (!(from instanceof HTMLElement) || !all.includes(from)) return false;
  const others = all.filter((x) => x !== from);
  const to =
    others[
      nextBox(
        from.getBoundingClientRect(),
        others.map((x) => x.getBoundingClientRect()),
        key,
      )
    ];
  if (to) focus(to);
  return to !== undefined;
}
