// The arrow keys of a remote or a keyboard among the links, buttons and fields of a page.
import { type Arrow, nextBox } from "./next-box.ts";

const TARGETS = "a[href], button:not([disabled]), input:not([disabled], [type=hidden])";
/** What the arrows pass by: a card's small buttons, which its own page has, too. Tab goes to them. */
const SKIP = "[data-arrows=skip], [aria-hidden=true], [inert]";
/** A row's link in its heading, "All". It comes after the row's last card, not on the way to the next row. */
const ASIDE = "[data-arrows=aside]";

/** Whether the arrows can go there now. */
export const isTarget = (x: Element): x is HTMLElement =>
  x instanceof HTMLElement && x.matches(TARGETS) && x.offsetParent !== null && !x.closest(SKIP);

const targets = (within: HTMLElement) => [...within.querySelectorAll(TARGETS)].filter(isTarget);

/** Where one can begin in there, in the order of the page. */
export const beginnings = (within: HTMLElement): HTMLElement[] =>
  (within.matches(TARGETS) ? [within] : targets(within)).filter((x) => !x.closest(ASIDE));

export function focusOn(to: HTMLElement): void {
  to.focus({ preventScroll: true });
  to.scrollIntoView({ block: "nearest" });
}

/** Into the results, the last searches, whatever is there; false when there is nothing to go to. */
export function focusFirst(within: HTMLElement | null): boolean {
  const [first] = within ? targets(within) : [];
  if (first) focusOn(first);
  return first !== undefined;
}

/** On to what lies in that direction; false when nothing does, or when the focus is not in there. */
export function arrowFocus(within: HTMLElement, key: Arrow, from: Element | null = document.activeElement): boolean {
  if (!from || from === within || !within.contains(from)) return false;
  const others = targets(within).filter((x) => x !== from);
  const next = (among: HTMLElement[], way: Arrow) =>
    among[
      nextBox(
        from.getBoundingClientRect(),
        among.map((x) => x.getBoundingClientRect()),
        way,
      )
    ];
  const direct = others.filter((x) => !x.closest(ASIDE));
  const row = others.filter((x) => from.closest("section")?.contains(x));
  let to = next(direct, key);
  if (from.closest(ASIDE)) {
    if (key === "ArrowLeft") to = next(row, "ArrowDown");
  } else if (!to && key === "ArrowRight") to = row.find((x) => x.closest(ASIDE));
  if (to) focusOn(to);
  return to !== undefined;
}
