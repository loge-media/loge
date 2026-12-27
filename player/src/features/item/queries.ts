import { queryOptions } from "@tanstack/react-query";
import { api, type CallOptions } from "../../lib/api.ts";
import { previewOf, rememberPreview, titlePreviewKey } from "./preview.ts";

export const itemKey = (id: string) => ["item", id] as const;

/** For a link that is only pointed at. */
type Ahead = Pick<CallOptions, "ahead">;

export const itemQuery = (id: string, options: Ahead = {}) =>
  queryOptions({
    queryKey: itemKey(id),
    queryFn: async ({ signal, client }) => {
      const item = await api.item(id, { signal, ...options });
      // A title of the catalogue gets a lasting id when it is opened first; its page moves there.
      if (item.id !== id) client.setQueryData(itemKey(item.id), item);
      return item;
    },
    staleTime: 30_000,
    // Shown at once when it is opened again, and brought up to date behind that.
    gcTime: 30 * 60_000,
  });

/** What comes after an episode, null after the last one. It is not worth waiting for long: the film before it is over. */
export const nextEpisodeQuery = (seriesId: string, episodeId: string) =>
  queryOptions({
    queryKey: ["item", seriesId, "next", episodeId] as const,
    queryFn: ({ signal }) => api.nextEpisode(seriesId, episodeId, { signal, timeoutMs: 8_000 }).then((r) => r.next),
    staleTime: 5 * 60_000,
    // without a connection the answer is no, not a page that waits for one
    networkMode: "always",
  });

/** Jellyfin's item for a title of the catalogue. Its search takes a second or two, so a link asks once it is pointed at. */
export const titleQuery = (kind: string, tmdb: string, options: Ahead = {}) =>
  queryOptions({
    queryKey: ["title", kind, tmdb] as const,
    queryFn: async ({ signal }) => {
      const opened = await api.openTitle(kind, tmdb, { signal, ...options });
      const preview = previewOf(titlePreviewKey(kind, tmdb));
      if (preview) rememberPreview(opened.id, preview);
      return opened;
    },
    // Jellyfin's ids of such titles do not outlive it
    staleTime: 60_000,
    gcTime: 60_000,
    retry: false,
  });

export const personQuery = (id: string, options: Ahead = {}) =>
  queryOptions({
    queryKey: ["person", id] as const,
    queryFn: ({ signal }) => api.person(id, { signal, ...options }),
    staleTime: 60_000,
    gcTime: 30 * 60_000,
  });

/** Below `requests`: a title that was asked for says so when the page is seen again. */
export const personMoreQuery = (id: string) =>
  queryOptions({
    queryKey: ["requests", "person", id] as const,
    queryFn: ({ signal }) => api.personMore(id, { signal, timeoutMs: 30_000 }),
    staleTime: 10 * 60_000,
    gcTime: 30 * 60_000,
    retry: false,
  });

const ASK_AGAIN_MS = 2_000;

/** "More like this". A question of its own, so the page does not wait for it. */
export const similarQuery = (id: string) =>
  queryOptions({
    queryKey: ["similar", id] as const,
    queryFn: ({ signal }) => api.similar(id, { signal }),
    staleTime: 10 * 60_000,
    gcTime: 30 * 60_000,
    retry: false,
    refetchInterval: (q) => (q.state.data?.pending && q.state.status !== "error" ? ASK_AGAIN_MS : false),
  });
