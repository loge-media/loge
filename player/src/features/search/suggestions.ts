// Titles for what is typed so far. Two questions: the library's names, which the server has in memory, soon after every
// letter; the catalogue, which asks outside, only once the typing pauses. A newer question ends the older one.
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { Suggestion } from "../../../../src/player/contracts.ts";
import { forms, matchRank } from "../../../../src/player/title-match.ts";
import { api } from "../../lib/api.ts";
import { useDebounced } from "../../lib/use-debounced.ts";

export const MIN_TYPED = 2;
const LIBRARY_MS = 100;
const CATALOG_MS = 400;
const ASK_AGAIN_MS = 1_500;

export const optionKey = (x: Suggestion): string => x.id ?? `${x.kind}-${x.tmdbId}`;

/** Until the answer for the new letters is there: those of the last one that still fit. So nothing blinks. */
export const stillFitting = (items: Suggestion[], typed: string): Suggestion[] => {
  const q = forms(typed);
  return items.filter((x) => matchRank(forms(x.name), q) !== null);
};

function useTitles(user: string, from: "library" | "catalog", typed: string, waitMs: number, on: boolean) {
  const q = useDebounced(typed, waitMs);
  const enabled = on && q.length >= MIN_TYPED;
  const query = useQuery({
    queryKey: ["search", user, "suggest", from, q],
    queryFn: ({ signal }) => api.suggestTitles(q, from, { signal }),
    enabled,
    staleTime: 60_000,
    retry: false,
    placeholderData: keepPreviousData,
    refetchInterval: (x) => (x.state.data?.pending && x.state.status !== "error" ? ASK_AGAIN_MS : false),
  });
  const items = query.data?.items ?? [];
  const settled = q === typed && !query.isPlaceholderData;
  return {
    items: settled ? items : stillFitting(items, typed),
    /** the answer for exactly these letters is there, or there will be none */
    answered: settled && (query.isError || (query.isSuccess && !query.data.pending)),
    waiting: enabled && query.isPending,
  };
}

export function useSuggestedTitles(user: string, text: string, on: boolean, outside: boolean) {
  const typed = text.trim();
  const library = useTitles(user, "library", typed, LIBRARY_MS, on);
  const catalog = useTitles(user, "catalog", typed, CATALOG_MS, on && outside);
  return {
    library: library.items,
    // Below the library, and not before it: else its titles would push these down under somebody's finger.
    catalog: library.waiting ? [] : catalog.items,
    answered: library.answered && (!outside || catalog.answered),
  };
}
