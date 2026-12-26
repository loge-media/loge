// The account's own last searches. They live on the server; here is only what this visit needs, under the user's id and
// gone with the session like everything else (use-logout.ts).
import { type QueryClient, queryOptions } from "@tanstack/react-query";
import type { SearchHistory } from "../../../../src/player/contracts.ts";
import { api } from "../../lib/api.ts";

const historyKey = (user: string) => ["search", user, "history"] as const;

export const historyQuery = (user: string) =>
  queryOptions({
    queryKey: historyKey(user),
    queryFn: ({ signal }) => api.searches({ signal }),
    // An older server has none; then there is nothing to show.
    retry: false,
  });

/** This search was used. Nobody waits for it, and it is no loss when it fails. */
export function rememberSearch(client: QueryClient, user: string, q: string): void {
  if (q.trim().length < 2) return;
  api.rememberSearch(q).then(
    async (history) => {
      await client.cancelQueries({ queryKey: historyKey(user) });
      // Somebody else may be signed in by now.
      if (client.getQueryData(historyKey(user))) client.setQueryData(historyKey(user), history);
    },
    () => undefined,
  );
}

/** One search, or all of them (`id` null): gone at once, and back when the server did not hear of it. */
export async function forgetSearch(client: QueryClient, user: string, id: string | null): Promise<void> {
  await client.cancelQueries({ queryKey: historyKey(user) });
  client.setQueryData<SearchHistory>(historyKey(user), (h) => ({
    searches: id === null ? [] : (h?.searches ?? []).filter((x) => x.id !== id),
  }));
  try {
    await (id === null ? api.forgetSearches() : api.forgetSearch(id));
  } catch (err) {
    void client.invalidateQueries({ queryKey: historyKey(user) });
    throw err;
  }
}
