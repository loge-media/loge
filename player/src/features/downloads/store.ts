import { queryOptions } from "@tanstack/react-query";
import { create } from "zustand";
import type { Download } from "../../../../src/player/contracts.ts";
import { api } from "../../lib/api.ts";
import { isTv } from "../player/remote.ts";
import { useConfig } from "../shell/config.ts";
import { forService } from "./labels.ts";

/** What the dialog is asked for: a film or an episode, and which version of it when the page knows. */
export interface DownloadTarget {
  itemId: string;
  title: string;
  mediaSourceId?: string | undefined;
  /** the version in words, where there are several */
  version?: string | undefined;
}

interface DownloadsState {
  target: DownloadTarget | null;
  listOpen: boolean;
  ask: (target: DownloadTarget | null) => void;
  showList: (open: boolean) => void;
}

export const useDownloads = create<DownloadsState>((set) => ({
  target: null,
  listOpen: false,
  ask: (target) => set({ target }),
  showList: (listOpen) => set({ listOpen }),
}));

/** Whether films can be taken along: the server offers it, and this is not a television. */
export function useCanDownload(): boolean {
  return useConfig().downloads === true && !isTv(navigator.userAgent);
}

export const unfinished = (d: Download): boolean => d.state === "queued" || d.state === "converting";

/** This user's downloads. Asked again while one is being converted, more often with the list in view. */
export const downloadsQuery = (inView: boolean) =>
  queryOptions({
    queryKey: ["downloads"] as const,
    queryFn: ({ signal }) => api.downloads({ signal }),
    staleTime: 5_000,
    refetchInterval: (q) => {
      const open = q.state.data?.downloads.filter(unfinished) ?? [];
      if (!open.length) return false;
      // the service may need days
      return open.every(forService) ? 30_000 : inView ? 2_000 : 5_000;
    },
  });
