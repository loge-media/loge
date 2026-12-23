// Loge Desktop's own updates (src/desktop/update): what the panel knows about them, for the page and the dot next to it.
import { queryOptions, useQuery } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { api, call } from "./api.ts";
import { desktop } from "./edition.ts";

export type Updates = InferResponseType<typeof api.desktop.updates.$get, 200>;

export const busy = (u: Updates | undefined) =>
  !!u && (u.phase === "checking" || u.phase === "downloading" || u.phase === "preparing");

export const updatesQuery = queryOptions({
  queryKey: ["desktop-updates"],
  queryFn: () => call(api.desktop.updates.$get()),
  refetchInterval: (q) => (busy(q.state.data) ? 1000 : 60_000),
  retry: false,
});

/** A version to look at, or the end of an update the user has not seen: worth a dot in the navigation. */
export const news = (u: Updates | undefined): boolean =>
  !!u && ((!!u.last && u.last.result !== "done") || (!!u.offer && !u.refused && u.phase !== "agreed"));

export const useNews = () => news(useQuery({ ...updatesQuery, enabled: desktop }).data);

/** The player is another address, but the same computer to cookies: it shows the dot at "Settings" (window-mode.tsx). */
export function tellPlayer(u: Updates | undefined) {
  // biome-ignore lint/suspicious/noDocumentCookie: the Cookie Store API is missing in Safari's engine before 18.4
  document.cookie = `loge-news=${news(u) ? "1" : ""}; path=/; SameSite=Strict; max-age=${news(u) ? 86_400 : 0}`;
}
