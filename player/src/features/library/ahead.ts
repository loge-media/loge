// The library before somebody opens it (docs/player.md §2.7k): the first page of each list with the covers one sees first.
// Always after the page on the screen is complete, one list after the other, and never while something else is open: whoever
// leaves for a film takes the line with them.
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import type { LibraryKind, LibraryPage, LibrarySort } from "../../../../src/player/contracts.ts";
import { firstScreen, posterImage } from "../../ui/poster-image.ts";
import { libraryQuery } from "./queries.ts";
import { budget } from "./thrift.ts";

/** What was loaded ahead is asked for again after this long, while the page it was loaded from is still open. */
const AGAIN_MS = 60_000;
/** A list takes some tens of milliseconds. One that takes this long comes over a slow line or from a busy server. */
const SLOW_MS = 1_000;
const COVERS_AT_ONCE = 2;
const PATIENCE_MS = 10_000;

export interface Wanted {
  kind: LibraryKind;
  sort: LibrarySort;
}

const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const idle = () =>
  new Promise<void>((done) =>
    "requestIdleCallback" in window ? requestIdleCallback(() => done(), { timeout: 2_000 }) : setTimeout(done, 200),
  );

function onScreen(img: HTMLImageElement): boolean {
  const { top, bottom, left, right, width } = img.getBoundingClientRect();
  return width > 0 && bottom > 0 && top < window.innerHeight && right > 0 && left < window.innerWidth;
}

/** Until the pictures one can see are there, or for so long. */
async function pageComplete(signal: AbortSignal): Promise<void> {
  const end = Date.now() + PATIENCE_MS;
  do {
    await wait(250);
    if (signal.aborted) return;
  } while (Date.now() < end && [...document.images].some((img) => !img.complete && onScreen(img)));
  await idle();
}

function loadCover(poster: string, signal: AbortSignal): Promise<void> {
  return new Promise((done) => {
    const img = new Image();
    const stop = () => {
      img.removeAttribute("srcset");
      img.removeAttribute("src");
      done();
    };
    signal.addEventListener("abort", stop, { once: true });
    img.onload = img.onerror = () => {
      signal.removeEventListener("abort", stop);
      done();
    };
    const { src, srcSet, sizes } = posterImage(poster);
    img.fetchPriority = "low";
    img.decoding = "async";
    img.sizes = sizes;
    if (srcSet) img.srcset = srcSet;
    if (src) img.src = src;
    else stop();
  });
}

async function loadCovers(page: LibraryPage | undefined, signal: AbortSignal): Promise<void> {
  const left = (page?.items ?? [])
    .slice(0, firstScreen(window.innerWidth, window.innerHeight))
    .flatMap((x) => x.poster ?? []);
  const next = async () => {
    for (let p = left.shift(); p && !signal.aborted; p = left.shift()) await loadCover(p, signal);
  };
  await Promise.all(Array.from({ length: COVERS_AT_ONCE }, next));
}

async function loadAhead(
  qc: QueryClient,
  userId: string,
  wanted: Wanted[],
  soon: boolean,
  signal: AbortSignal,
): Promise<void> {
  if (!soon) await pageComplete(signal);
  const lists: Array<LibraryPage | undefined> = [];
  let slow = false;
  for (const { kind, sort } of wanted) {
    if (signal.aborted || document.hidden || budget() === "nothing") return;
    const query = libraryQuery(userId, kind, sort, { priority: "low", ahead: true });
    // A list somebody has scrolled through would be loaded anew with all its pages. From the start page it begins again
    // at its first one; next to an open list it waits until it is asked for.
    const known = qc.getQueryState(query.queryKey);
    const long = (known?.data?.pages.length ?? 0) > 1;
    if (known?.data && long) {
      if (soon) continue;
      const cut = { pages: known.data.pages.slice(0, 1), pageParams: known.data.pageParams.slice(0, 1) };
      qc.setQueryData(query.queryKey, cut, { updatedAt: known.dataUpdatedAt });
    }
    const start = performance.now();
    await qc.prefetchInfiniteQuery({ ...query, staleTime: long ? 0 : AGAIN_MS });
    slow ||= performance.now() - start > SLOW_MS;
    lists.push(qc.getQueryData(query.queryKey)?.pages[0]);
  }
  // Covers new to Jellyfin have to be made smaller, and a film it is converting needs the processor more.
  if (lists.some((page) => page?.busy)) return;
  if (soon) await pageComplete(signal);
  for (const page of lists) {
    if (signal.aborted || document.hidden || slow || budget() !== "covers") return;
    await loadCovers(page, signal);
  }
}

/**
 * Loads these ahead once `ready` is set, and again whenever `at` changes (the page on the screen was brought up to date).
 * `soon`: the lists do not wait for the pictures on the screen, because the next tap may well ask for one of them.
 */
export function useLibraryAhead(
  userId: string,
  wanted: Wanted[],
  { ready, at = 0, soon = false }: { ready: boolean; at?: number; soon?: boolean },
): void {
  const qc = useQueryClient();
  const router = useRouter();
  const key = JSON.stringify(wanted);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `at` is what starts it again
  useEffect(() => {
    if (!ready) return;
    const stop = new AbortController();
    const lists = JSON.parse(key) as Wanted[];
    void loadAhead(qc, userId, lists, soon, stop.signal).then(() => {
      // the code of these pages, too
      if (!soon && !stop.signal.aborted && budget() !== "nothing")
        for (const { kind } of lists) void router.preloadRoute({ to: `/${kind}` });
    });
    return () => stop.abort();
  }, [qc, router, userId, key, ready, at, soon]);
}
