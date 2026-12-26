import { Dialog } from "@base-ui/react/dialog";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { CircleCheck } from "lucide-react";
import { useState } from "react";
import type { Episode, ItemDetail, MediaCard } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import type { Translator } from "../../i18n/translate.ts";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { episodeLine } from "../../ui/media.tsx";
import { useConfig } from "../shell/config.ts";
import { toast } from "../shell/toast-store.ts";

/** An app brings its own player, and the server may be older than that: then there is no button. */
export const useCanMark = (): boolean => useConfig().watched === true;

export interface WatchedTarget {
  id: string;
  kind: MediaCard["kind"] | "Season";
  /** of an episode or a season */
  seriesId: string | null;
  title: string;
  played: boolean;
}

/** On the start page an episode is named with its series. */
export const cardTarget = (item: MediaCard, tr: Translator): WatchedTarget => ({
  ...item,
  title: item.kind === "Episode" ? [item.seriesName, episodeLine(item, tr)].filter(Boolean).join(" · ") : item.name,
});

/** What the open pages show, at once; Jellyfin's own answer follows. */
function show(qc: QueryClient, { id, kind, seriesId }: WatchedTarget, on: boolean): void {
  const mark = <T extends MediaCard>(x: T): T => ({ ...x, played: on, progress: null });
  qc.setQueryData<ItemDetail>(["item", id], (old) =>
    old
      ? {
          ...mark(old),
          resumeTicks: null,
          lastVersion: null,
          seasons: old.seasons.map((s) => ({ ...s, played: on })),
        }
      : old,
  );
  if (kind === "Season" && seriesId) {
    qc.setQueryData<ItemDetail>(["item", seriesId], (old) =>
      old ? { ...old, seasons: old.seasons.map((s) => (s.id === id ? { ...s, played: on } : s)) } : old,
    );
  }
  const lists =
    kind === "Series" ? ["episodes", id] : kind === "Season" ? ["episodes", seriesId, id] : ["episodes", seriesId];
  if (kind !== "Movie") {
    qc.setQueriesData<{ episodes: Episode[] }>({ queryKey: lists }, (old) =>
      old ? { episodes: old.episodes.map((e) => (kind !== "Episode" || e.id === id ? mark(e) : e)) } : old,
    );
  }
}

/**
 * Marks a film, an episode, a season or a series as watched, and back. The last two ask first: they change many episodes,
 * and nobody could undo that. `small` is the round one on a card.
 */
export function WatchedButton({ target, small = false }: { target: WatchedTarget; small?: boolean }) {
  const { t } = useT();
  const qc = useQueryClient();
  // `on`: what is asked, which stays while the dialog fades
  const [ask, setAsk] = useState({ open: false, on: true });
  const save = useMutation({
    mutationFn: (on: boolean) => api.played(target.id, on),
    onSuccess: (_d, on) => show(qc, target, on),
    onError: () => toast(t("item.saveFailed")),
    // Also after a failure: some episodes may be marked by then.
    onSettled: () => {
      for (const queryKey of [["item"], ["episodes"], ["home"], ["library"]]) void qc.invalidateQueries({ queryKey });
    },
  });
  const on = save.isPending ? save.variables : target.played;
  const many = target.kind === "Season" || target.kind === "Series";
  const season = target.kind === "Season";
  const label = on ? t(season ? "watched.seasonOn" : "watched.on") : t(season ? "watched.markSeason" : "watched.mark");
  return (
    <>
      <button
        type="button"
        aria-label={small ? t(on ? "watched.unmarkOne" : "watched.markOne", { title: target.title }) : undefined}
        title={on ? t("watched.onTitle") : small ? t("watched.mark") : undefined}
        disabled={save.isPending}
        onClick={() => (many ? setAsk({ open: true, on: !on }) : save.mutate(!on))}
        className={cn(small ? "lg-icon-btn" : "lg-btn lg-btn-glass lg-glass", season && "lg-btn-sm", on && "text-ok")}
      >
        {/* full or hollow: the colour alone does not say it */}
        <CircleCheck aria-hidden="true" strokeWidth={1.8} className={cn(on && "fill-ok text-on-light")} />
        {!small && <span>{label}</span>}
      </button>
      {many && (
        <Dialog.Root open={ask.open} onOpenChange={(open) => setAsk((x) => ({ ...x, open }))}>
          <Dialog.Portal>
            <Dialog.Backdrop className="lg-backdrop" />
            <Dialog.Popup className="lg-dialog lg-popover">
              <div className="min-h-0 overflow-y-auto px-6 pt-6 pb-5">
                <Dialog.Title className="text-2xl font-bold tracking-tight text-balance">
                  {t(ask.on ? "watched.askOn" : "watched.askOff")}
                </Dialog.Title>
                <Dialog.Description className="mt-2 text-md text-pretty text-ink-2">
                  {t(ask.on ? "watched.askOnLead" : "watched.askOffLead", { title: target.title })}
                </Dialog.Description>
              </div>
              <footer className="flex flex-wrap justify-end gap-2.5 px-6 pb-6">
                <Dialog.Close className="lg-btn lg-btn-sm lg-btn-glass lg-glass">{t("common.cancel")}</Dialog.Close>
                <button
                  type="button"
                  className="lg-btn lg-btn-sm lg-btn-primary"
                  onClick={() => {
                    setAsk((x) => ({ ...x, open: false }));
                    save.mutate(ask.on);
                  }}
                >
                  {t(ask.on ? "watched.confirmOn" : "watched.confirmOff")}
                </button>
              </footer>
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      )}
    </>
  );
}
