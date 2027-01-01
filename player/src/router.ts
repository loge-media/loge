import { hashKey, type QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import type { Me } from "../../src/player/contracts.ts";
import { markSignedOut, meQueryKey } from "./features/auth/session.ts";
import { clearPreviews } from "./features/item/preview.ts";
import { type ArrowKeys, installArrowKeys } from "./features/shell/arrow-keys.ts";
import { installPageTransitions, watchSwipes } from "./features/shell/page-transition.ts";
import { setSessionLostHandler } from "./lib/api.ts";
import { logClientError } from "./lib/client-log.ts";
import { createQueryClient } from "./lib/query-client.ts";
import { routeTree } from "./routeTree.gen.ts";

function createAppRouter(queryClient: QueryClient) {
  return createRouter({
    routeTree,
    context: { queryClient },
    defaultPreload: "intent",
    defaultPreloadDelay: 100,
    // The guard's `me` lives in the query cache; the router itself never caches loader data.
    defaultPreloadStaleTime: 0,
    scrollRestoration: true,
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
  interface StaticDataRouteOption {
    /**
     * This watch page starts with what was picked on the title's page (start-tracks.ts). An app that has a watch page of
     * its own says so once it does, and the title's page offers nothing before.
     */
    startsAsPicked?: boolean;
  }
}

/** Pages that work without a session; a 401 there is theirs to explain. */
const OPEN_PATHS = /^\/(login|auth\/handoff)(\/|$)/;

/** Query client and router, wired so that a lost session anywhere leads to the sign-in page and back. */
export function createApp(): { queryClient: QueryClient; router: AppRouter } {
  const queryClient = createQueryClient({
    onServerError: (err) => logClientError("warn", `api ${err.status} ${err.code}`),
  });
  watchSwipes();
  const router = createAppRouter(queryClient);
  setSessionLostHandler(() => {
    const location = router.state.location;
    // The guard's own first probe redirects by itself; only an established session is "lost".
    if (OPEN_PATHS.test(location.pathname) || queryClient.getQueryData(meQueryKey) === undefined) return;
    markSignedOut();
    clearPreviews();
    // Leave the shell before clearing, or its `me` observer would refetch (and 401) once more. The sign-in page is there
    // by then and may have just asked for the profiles: without that question its form never comes.
    void router
      .navigate({ to: "/login", search: { redirect: location.href }, replace: true })
      .then(() =>
        queryClient.removeQueries({ predicate: (q) => !["config", "profiles"].includes(String(q.queryKey[0])) }),
      );
  });
  forgetOtherAccounts(queryClient, router);
  focusMainOnNavigate(router, installArrowKeys(router));
  installPageTransitions(router);
  return { queryClient, router };
}

/**
 * Somebody else signed in from another tab, which shares the cookie with this one: nothing the last account was shown
 * stays, neither on the screen nor for later.
 */
function forgetOtherAccounts(queryClient: QueryClient, router: AppRouter): void {
  let last: string | undefined;
  // Not in older Safaris and televisions: there a tab finds out when somebody comes back to it.
  const tabs = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("loge.signed-in");
  tabs?.addEventListener("message", () => void queryClient.invalidateQueries({ queryKey: meQueryKey }));
  queryClient.getQueryCache().subscribe((event) => {
    if (
      event.type !== "updated" ||
      event.action.type !== "success" ||
      hashKey(event.query.queryKey) !== hashKey(meQueryKey)
    )
      return;
    // set by a sign-in on this page, not an answer about the session
    if (event.action.manual) tabs?.postMessage(null);
    const { userId } = event.query.state.data as Me;
    const other = last !== undefined && last !== userId;
    last = userId;
    if (!other) return;
    clearPreviews();
    void queryClient.resetQueries({
      predicate: (q) => !["config", "auth", "profiles"].includes(String(q.queryKey[0])),
    });
    // What the last account was watching ends; it is not the next one's.
    if (router.state.location.pathname.startsWith("/watch/")) void router.navigate({ to: "/", replace: true });
    else void router.invalidate();
  });
}

/** Nobody goes further back than that. */
const MAX_LEFT = 100;

/**
 * After an in-app move to another page, focus goes to `<main>` (tabIndex -1), so a screen reader starts reading the
 * new page and the next Tab doesn't walk the top bar again. Back goes to the link that led to the page left, or a
 * television's remote would start at the top again.
 */
function focusMainOnNavigate(router: AppRouter, arrows: ArrowKeys): void {
  let restoring = false;
  /** The link each entry of the history was left by: which one of those that lead there, for a page can have several. */
  const left = new Map<string, { href: string; nth: number }>();
  const linksTo = (href: string, within = "") =>
    document.querySelectorAll<HTMLAnchorElement>(`${within} a[href="${CSS.escape(href)}"]`);
  document.addEventListener(
    "click",
    ({ target }) => {
      const link = target instanceof Element ? target.closest("a[href]") : null;
      const href = link?.getAttribute("href");
      const key = router.state.location.state.__TSR_key;
      if (!link || !href || !key) return;
      left.delete(key);
      left.set(key, { href, nth: [...linksTo(href)].indexOf(link as HTMLAnchorElement) });
      if (left.size > MAX_LEFT) left.delete(left.keys().next().value as string);
    },
    true,
  );
  router.history.subscribe(({ action }) => {
    restoring = action.type === "BACK" || action.type === "FORWARD" || action.type === "GO";
    if (restoring) arrows.wait();
  });
  router.subscribe("onResolved", ({ fromLocation, toLocation, pathChanged }) => {
    const restore = restoring;
    restoring = false;
    if (!fromLocation || !pathChanged) return arrows.go();
    if (restore) {
      // A long list draws the cards below the screen a moment after the others.
      const before = document.activeElement;
      const by = left.get(toLocation.state.__TSR_key ?? "");
      const find = (frames: number) => {
        if (document.activeElement !== before) return arrows.go();
        const links = by ? linksTo(by.href) : linksTo(fromLocation.href, "#main");
        // A row above it may still be on its way, or gone for good.
        const link = links[by?.nth ?? 0] ?? (frames === 0 ? links[links.length - 1] : undefined);
        if (link) link.focus({ preventScroll: true });
        else if (frames > 0) return void requestAnimationFrame(() => find(frames - 1));
        arrows.go();
      };
      find(60);
      return;
    }
    const main = document.getElementById("main");
    // The search page has put it into its field already.
    if (document.activeElement === main || !main?.contains(document.activeElement))
      main?.focus({ preventScroll: true });
    arrows.go();
  });
}
