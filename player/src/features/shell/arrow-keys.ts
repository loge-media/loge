// A television's remote, or a keyboard's arrows, on every page but the film: from tile to tile, into the bar and back.
// Who steers with them always has something in focus, also when a page opens; with a mouse, a finger or Tab nothing
// changes. A browser that moves the focus itself leaves a key alone that was used here (docs/player.md §2.7m).
import { arrowFocus, beginnings, focusFirst, focusOn, isTarget } from "../../lib/arrow-focus.ts";
import { type Arrow, isArrow } from "../../lib/next-box.ts";
import type { AppRouter } from "../../router.ts";
import { isTv } from "../player/remote.ts";

/** Where a page begins: the element, or the first one in it. A page still loading has none yet. */
const START = "[data-start]";
/** The page is there, and may have nothing in it to go to. */
const EMPTY = "[data-empty]";
const DIALOG = "[role=dialog], [role=alertdialog]";
/** They have a use for the arrows themselves. */
const OWN =
  "textarea, select, audio, video, [contenteditable], [role=menu], [role=listbox], [role=slider], [role=radiogroup], [role=tablist]";

/** Up and down change what is in them. */
const VALUES = "[type=range], [type=number], [type=radio], [type=date], [type=time]";

/** What can take the focus away, or bring what it waits for. */
const CHANGES = { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "inert", "href"] };

/** A menu or a dialog that closes gives the focus back itself, a moment later. */
const SETTLE_MS = 50;

export interface ArrowKeys {
  /** Somebody goes back: the link that led away gets the focus, once it is there. */
  wait(): void;
  /** The page is there. */
  go(): void;
}

const byId = (id: string) => document.getElementById(id);
const shown = (selector: string) => {
  const el = document.querySelector<HTMLElement>(selector);
  return el?.getClientRects().length ? el : null;
};
/** Nothing has the focus, or only the page as a whole. */
const idle = () => {
  const at = document.activeElement;
  return !at || at === document.body || at.id === "main";
};
/** A long text that has the focus is read to its end first. */
const scrolls = (at: Element | null | undefined, key: Arrow) =>
  !!at &&
  !isTarget(at) &&
  (key === "ArrowDown" ? at.scrollTop + at.clientHeight < at.scrollHeight - 1 : key === "ArrowUp" && at.scrollTop > 0);
const onScreen = (el: HTMLElement) => {
  const { top, bottom } = el.getBoundingClientRect();
  const height = (selector: string) => shown(selector)?.offsetHeight ?? 0;
  return top >= height(".lg-topbar") && bottom <= innerHeight - height(".lg-tabbar");
};

/** Where this page begins; further down in it, with what one sees of it. */
function start(): HTMLElement | undefined {
  const all = [...document.querySelectorAll<HTMLElement>(`#main ${START}`)].flatMap(beginnings);
  return (scrollY > 0 ? all.find(onScreen) : undefined) ?? all[0];
}

/** The bar's link to this page, never the account: its menu is no way on. A narrow window has its links at the bottom. */
function inBar(bar = shown(".lg-topbar nav") ? shown(".lg-topbar") : shown(".lg-tabbar")): HTMLElement | undefined {
  const all = bar ? beginnings(bar) : [];
  const links = all.filter((x) => x.closest("nav"));
  return all.find((x) => x.matches("nav [aria-current], .lg-search-pill[aria-current]")) ?? links[0] ?? all[0];
}

export function installArrowKeys(router: AppRouter): ArrowKeys {
  const tv = isTv(navigator.userAgent);
  /** The arrows were used last, not a pointer or Tab. */
  let steering = false;
  let waiting = false;
  /** What had the focus last on this page. */
  let last: HTMLElement | null = null;
  let due: ReturnType<typeof setTimeout> | undefined;

  const film = () => router.state.location.pathname.startsWith("/watch/");

  /** Nobody who steers is left without a focus: when a page opens, and when what had it goes away. */
  const settle = () => {
    due = undefined;
    if (!steering || waiting || film() || !idle()) return;
    // A button that saves is off for that long.
    const to = last?.isConnected ? last : (start() ?? (document.querySelector(`#main ${EMPTY}`) ? inBar() : undefined));
    if (to && isTarget(to)) focusOn(to);
  };
  const soon = () => {
    if (steering && !due) due = setTimeout(settle, SETTLE_MS);
  };
  const watched = new MutationObserver(soon);
  const steer = (on: boolean) => {
    if (on === steering) return;
    steering = on;
    if (on) watched.observe(document, CHANGES);
    else watched.disconnect();
  };
  steer(tv);

  /** False when nothing lies that way, and the page scrolls as ever. */
  const move = (key: Arrow): boolean => {
    if (step(key) && !idle()) return true;
    if (!idle() || !last?.isConnected || !isTarget(last)) return key === "ArrowLeft" || key === "ArrowRight";
    focusOn(last);
    return true;
  };
  const step = (key: Arrow): boolean => {
    const main = byId("main");
    const at = idle() ? last : document.activeElement;
    const back = last?.isConnected && isTarget(last) ? last : undefined;
    const begin = () => start() ?? (main ? beginnings(main)[0] : undefined);
    const zones = [shown(".lg-topbar"), main, shown(".lg-tabbar")].filter((x) => x !== null);
    const zone = at?.isConnected ? zones.findIndex((x) => x.contains(at)) : -1;
    const here = zones[zone];
    if (!here || (idle() && !(at instanceof HTMLElement && onScreen(at)))) {
      const to = begin() ?? inBar();
      if (to) focusOn(to);
      return to !== undefined;
    }
    if (arrowFocus(here, key, at)) {
      // The top of a page is seen whole, with its title.
      const up = key === "ArrowUp" && document.activeElement?.getBoundingClientRect();
      if (up && up.bottom + scrollY < innerHeight - 40) scrollTo({ top: 0 });
      return true;
    }
    // The end of a row is an end.
    if (key === "ArrowLeft" || key === "ArrowRight") return true;
    const next = zones[zone + (key === "ArrowDown" ? 1 : -1)];
    const to = next === main ? (back ?? begin()) : next && inBar(next);
    if (to) focusOn(to);
    return to !== undefined;
  };

  /** Whether the arrow has done something here. */
  const press = (key: Arrow): boolean => {
    const at = document.activeElement;
    const updown = key === "ArrowUp" || key === "ArrowDown";
    if (at instanceof HTMLInputElement) {
      // There they move the cursor, and a browser may offer what was typed before.
      if (!updown || at.matches(VALUES) || !(tv || (at.autocomplete === "off" && !at.value))) return false;
    } else if (at?.closest(OWN)) return false;
    const dialog = at?.closest<HTMLElement>(DIALOG);
    if (dialog) return (at === dialog && focusFirst(dialog)) || (!scrolls(at, key) && arrowFocus(dialog, key));
    // Something lies over the page, whoever has the focus.
    if (document.querySelector(`${DIALOG}, [role=menu]`)) return false;
    return move(key);
  };

  const plain = (e: KeyboardEvent): e is KeyboardEvent & { key: Arrow } =>
    isArrow(e.key) && !(e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.isComposing) && !film();

  /** Before the page has the key. */
  const onKeyFirst = (e: KeyboardEvent) => {
    const steered = steering;
    if (e.key === "Tab") steer(false);
    // Its pointer has been put down.
    else if (tv) steer(true);
    const at = document.activeElement;
    if (!plain(e) || !at) return;
    // An arrow opens a menu, too, and whoever only passes its button would have to find the way out.
    const passes = steered && at.matches("[aria-haspopup]:not(input, [aria-expanded=true])");
    // A dialog keeps the arrows to itself, and does nothing with them.
    const used = (passes || at.closest(DIALOG)) && press(e.key);
    if (!used && !passes) return;
    steer(true);
    e.preventDefault();
    e.stopPropagation();
  };
  const onKey = (e: KeyboardEvent) => {
    if (!plain(e)) return;
    const at = document.activeElement;
    // A page that has moved the focus itself, as the search does.
    const used = e.defaultPrevented ? at?.matches("a, button:not([aria-haspopup])") : press(e.key);
    if (!used) return;
    steer(true);
    e.preventDefault();
  };

  window.addEventListener("keydown", onKeyFirst, true);
  window.addEventListener("keydown", onKey);
  window.addEventListener("pointerdown", () => steer(false), true);
  document.addEventListener("focusin", ({ target }) => {
    if (target instanceof HTMLElement && target.id !== "main" && byId("main")?.contains(target)) last = target;
  });

  return {
    wait() {
      waiting = true;
      last = null;
    },
    go() {
      waiting = false;
      if (!last?.isConnected) last = null;
      soon();
    },
  };
}
