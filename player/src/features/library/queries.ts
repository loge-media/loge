import { infiniteQueryOptions } from "@tanstack/react-query";
import {
  LIBRARY_PAGE_SIZE,
  type LibraryKind,
  type LibraryPage,
  type LibrarySort,
  LibrarySortSchema,
  type MediaCard,
} from "../../../../src/player/contracts.ts";
import { api, type CallOptions } from "../../lib/api.ts";

/** The order stands in the address, so going back finds it again. The first one is not written there. */
export interface LibrarySearch {
  sort?: LibrarySort;
}

export const DEFAULT_SORT: LibrarySort = "added";

export function librarySearch(search: { sort?: unknown }): LibrarySearch {
  const sort = LibrarySortSchema.safeParse(search.sort);
  return sort.success && sort.data !== DEFAULT_SORT ? { sort: sort.data } : {};
}

/** A list this young is shown without asking again; an older one is shown and brought up to date behind that. */
const FRESH_MS = 5_000;
/** And one this old is not shown at all until the server has confirmed it: titles go, and so do permissions. */
const TRUST_MS = 5 * 60_000;
/** Long enough to come back from a film to the same place in the list. */
const KEEP_MS = 4 * 60 * 60_000;

/** `userId` is part of the key: what one account may see is never another one's answer. */
export const libraryQuery = (
  userId: string,
  kind: LibraryKind,
  sort: LibrarySort,
  options: Pick<CallOptions, "priority" | "ahead"> = {},
) =>
  infiniteQueryOptions({
    queryKey: ["library", userId, kind, sort] as const,
    queryFn: ({ pageParam, signal }) => api.library(kind, sort, pageParam, { signal, ...options }),
    initialPageParam: 0,
    getNextPageParam: (last: LibraryPage) => {
      const next = last.start + LIBRARY_PAGE_SIZE;
      return next < last.total ? next : undefined;
    },
    staleTime: FRESH_MS,
    gcTime: KEEP_MS,
  });

/** Whether a kept list has to be confirmed before it is shown. `at`: when the server gave it. */
export const tooOld = (at: number, now = Date.now()): boolean => now - at > TRUST_MS;

/** The list that stays on the screen until the next one is there: the same account's and the same kind only. */
export const staysFor = (userId: string, kind: LibraryKind, previous: readonly unknown[] | undefined): boolean =>
  previous?.[1] === userId && previous[2] === kind;

/** Each title once: a new film moves the ones behind it, and the next page then starts with one that is there already. */
export function uniqueItems(pages: readonly LibraryPage[]): MediaCard[] {
  const seen = new Map<string, MediaCard>();
  for (const page of pages) for (const item of page.items) if (!seen.has(item.id)) seen.set(item.id, item);
  return [...seen.values()];
}
