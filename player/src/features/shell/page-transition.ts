// From a card to its title's page and back: the picture that was tapped becomes the page's picture, and the other way
// round. The browser's view transition does it, with pictures of both pages, so nothing of it is laid out here. Without
// it the new page fades in. The page is asked for before anything moves, and can be used while it does.
import type { AppRouter } from "../../router.ts";

const TITLE = /^\/(item|title)\//;
/** The mark of a picture that can become a title's picture: the one inside the link, or beside it in a `data-hero`. */
const PICTURE = "[data-title-art]";
/** Longer ago than this, a tap did not start what comes now. */
const TAP_MS = 1_000;
const FADE_MS = 200;
/** The browser takes its picture of the old page first. Where that takes longer, nobody waits for it. */
const PATIENCE_MS = 90;
/** So many in a row, and this device gets the fade. */
const TOO_SLOW = 2;
const MAX = 50;

interface Tap {
  picture: Element | null;
  href: string;
  at: number;
}

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const pictureOf = (link: Element): Element | null =>
  link.querySelector(PICTURE) ?? link.closest("[data-hero]")?.querySelector(PICTURE) ?? null;

const middle = (el: Element) => {
  const r = el.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
};

/** Whether its middle is on the screen. A picture that comes from outside would only fly past. */
function inView(el: Element): boolean {
  const { x, y } = middle(el);
  return x > 0 && y > 0 && x < innerWidth && y < innerHeight;
}

/** The card a page was opened from, among all that lead there: a title can be in two rows. */
function cardOf(href: string, was: { x: number; y: number }): Element | null {
  const far = (el: Element) => Math.hypot(middle(el).x - was.x, middle(el).y - was.y);
  return [...document.querySelectorAll(`a[href="${CSS.escape(href)}"]`)]
    .flatMap((link) => pictureOf(link) ?? [])
    .filter(inView)
    .reduce<Element | null>((best, el) => (best && far(best) <= far(el) ? best : el), null);
}

const titlePicture = () => {
  const el = document.querySelector("[data-title-picture]");
  return el && inView(el) ? el : null;
};

let late = 0;
/** `over` settles when the pictures stand still again. */
let turning: { over: Promise<void>; skip: () => void; clean: () => void } | null = null;

/** Runs `change` between the two pictures. `null` where there is none: then only the pages fade. */
function turn(change: () => Promise<void>, from: Element | null, to: () => Element | null): Promise<void> {
  const root = document.documentElement;
  const call = (el: Element | null | undefined, name: string) => {
    if (el instanceof HTMLElement) el.style.viewTransitionName = name;
  };
  // The start page's large picture has words over it, which go with it.
  const name = (el: Element | null, on: boolean) => {
    call(el, on ? "title-picture" : "");
    call(el?.closest("[data-hero]")?.querySelector("[data-hero-text]"), on ? "hero-text" : "");
  };
  // One that still runs is cut short by this. Its names go now: later they would be this one's.
  turning?.clean();
  let arrived: Element | null = null;
  // Only for as long as it runs: a name makes a layer of its own.
  root.dataset.turning = "";
  name(from, true);
  const transition = document.startViewTransition(async () => {
    clearTimeout(waiting);
    name(from, false);
    await change();
    // Overtaken by the next one already.
    if (turning !== now) return;
    arrived = to();
    name(arrived, true);
  });
  // Skipped, it changes the page at once.
  const waiting = setTimeout(() => {
    late++;
    transition.skipTransition();
  }, PATIENCE_MS);
  // Refused in a hidden tab, or when the next one has begun: the page is there all the same.
  transition.ready.then(
    () => {
      late = 0;
    },
    () => undefined,
  );
  const now = {
    over: transition.finished
      .catch(() => undefined)
      .then(() => {
        if (turning !== now) return;
        now.clean();
        turning = null;
        delete root.dataset.turning;
      }),
    skip: () => transition.skipTransition(),
    clean: () => name(arrived, false),
  };
  turning = now;
  return transition.updateCallbackDone;
}

/** While the browser shows its pictures of the pages, no element of theirs is tapped: the page is there at once, and is. */
function tapThrough(e: MouseEvent): void {
  if (!turning || e.target !== document.documentElement) return;
  const { clientX, clientY } = e;
  void turning.over.then(() => {
    document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>("a, button")?.click();
  });
  turning.skip();
}

async function fadeIn(change: () => Promise<void>): Promise<void> {
  await change();
  document.getElementById("main")?.animate({ opacity: [0, 1] }, { duration: FADE_MS, easing: "ease-out" });
}

/** The browser has shown the way back already, under the finger that swiped. */
let shown = false;

/** Before there is a router: its own listener starts to change the page, and at a window they come in their order. */
export function watchSwipes(): void {
  window.addEventListener("popstate", (e) => {
    shown = "hasUAVisualTransition" in e && e.hasUAVisualTransition === true;
  });
}

export function installPageTransitions(router: AppRouter): void {
  let tap: Tap | null = null;
  /** by the entry of the history a title was opened from */
  const opened = new Map<string, { href: string; was: { x: number; y: number } }>();

  document.addEventListener(
    "click",
    (e) => {
      tapThrough(e);
      const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
      const href = link?.getAttribute("href");
      tap = link && href ? { picture: pictureOf(link), href, at: performance.now() } : null;
    },
    true,
  );

  router.startViewTransition = (change) => {
    const from = router.state.resolvedLocation;
    const to = router.latestLocation;
    const tapped = tap && performance.now() - tap.at < TAP_MS ? tap : null;
    tap = null;
    if (!from || from.pathname === to.pathname || still()) return change();
    // A suggested title has been found and moves on to its own page, which would take the picture away on its way. That
    // page's details are being asked for already.
    if (turning && !tapped && to.state.__TSR_index === from.state.__TSR_index) return turning.over.then(change);
    const run = (old: Element | null, next: () => Element | null) =>
      typeof document.startViewTransition === "function" && late < TOO_SLOW ? turn(change, old, next) : fadeIn(change);

    const { __TSR_index: before = 0, __TSR_key: key = "" } = from.state;
    const { __TSR_index: now = 0, __TSR_key: target = "" } = to.state;
    if (now < before) {
      const card = opened.get(target);
      if (shown || !card || !TITLE.test(from.pathname)) return change();
      return run(titlePicture(), () => cardOf(card.href, card.was));
    }
    if (TITLE.test(to.pathname) && tapped?.href === to.href) {
      const picture = tapped.picture?.isConnected && inView(tapped.picture) ? tapped.picture : null;
      opened.delete(key);
      if (key && picture) {
        opened.set(key, { href: tapped.href, was: middle(picture) });
        if (opened.size > MAX) opened.delete(opened.keys().next().value as string);
      }
      return run(picture, titlePicture);
    }
    // Signed out, or on to the next profile.
    if (to.pathname === "/login") return run(null, () => null);
    return change();
  };
}
