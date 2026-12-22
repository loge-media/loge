import { Dialog } from "@base-ui/react/dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CircleAlert, Inbox, LoaderCircle, X } from "lucide-react";
import { useId, useState } from "react";
import type { CatalogTitle, CreateRequest } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { errorText } from "../../lib/errors.ts";
import { toast } from "../shell/toast-store.ts";

export const myRequestsKey = ["requests", "mine"] as const;

function useCreateRequest(title: string, onDone?: () => void) {
  const qc = useQueryClient();
  const tr = useT();
  return useMutation({
    mutationFn: (body: CreateRequest) => api.createRequest(body),
    onSuccess: () => {
      toast(tr.t("request.done", { title }));
      void qc.invalidateQueries({ queryKey: ["requests"] });
      onDone?.();
    },
    onError: (err) => toast(errorText(err, tr)),
  });
}

/** "Request" for a title from the catalogue search: films at once, series through the season picker. */
export function RequestButton({ title }: { title: CatalogTitle }) {
  const { t } = useT();
  const [done, setDone] = useState(false);
  const [open, setOpen] = useState(false);
  const create = useCreateRequest(title.title, () => setDone(true));
  const already = title.availability === "pending" || title.availability === "processing";

  if (done || already) {
    return (
      <span className="lg-tag lg-tag-accent-soft">
        <Check aria-hidden="true" className="size-3" />
        {t("request.requested")}
      </span>
    );
  }
  if (title.mediaType === "tv") {
    return (
      <>
        <button type="button" className="lg-btn lg-btn-sm lg-btn-glass lg-glass" onClick={() => setOpen(true)}>
          <Inbox aria-hidden="true" strokeWidth={1.8} />
          {t("request.button")}
        </button>
        <SeasonPicker
          tmdbId={title.tmdbId}
          title={title.title}
          open={open}
          onOpenChange={setOpen}
          onDone={() => setDone(true)}
        />
      </>
    );
  }
  return (
    <button
      type="button"
      className="lg-btn lg-btn-sm lg-btn-glass lg-glass"
      disabled={create.isPending}
      onClick={() => create.mutate({ mediaType: "movie", tmdbId: title.tmdbId })}
    >
      {create.isPending ? (
        <LoaderCircle aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
      ) : (
        <Inbox aria-hidden="true" strokeWidth={1.8} />
      )}
      {create.isPending ? t("request.sending") : t("request.button")}
    </button>
  );
}

/** Which seasons of a series to request: all of them, or a choice. Seasons already there or asked for are shown off. */
export function SeasonPicker({
  tmdbId,
  title,
  open,
  onOpenChange,
  onDone,
}: {
  tmdbId: number;
  title: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone?: () => void;
}) {
  const tr = useT();
  const { t, tn } = tr;
  const id = useId();
  const seasons = useQuery({
    queryKey: ["requests", "tv", tmdbId],
    queryFn: ({ signal }) => api.tvSeasons(tmdbId, { signal }),
    enabled: open,
    staleTime: 60_000,
  });
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [all, setAll] = useState(true);
  const [missing, setMissing] = useState(false);
  const create = useCreateRequest(title, () => {
    onOpenChange(false);
    onDone?.();
  });
  const listed = (seasons.data?.seasons ?? []).filter((s) => s.number > 0);
  const requestable = listed.filter((s) => s.availability === "unknown" || s.availability === "partial");

  const submit = () => {
    if (!all && picked.size === 0) {
      setMissing(true);
      return;
    }
    create.mutate({ mediaType: "tv", tmdbId, seasons: all ? "all" : [...picked].sort((a, b) => a - b) });
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="lg-backdrop" />
        <Dialog.Popup className="lg-dialog lg-popover">
          <header className="flex items-start gap-4 px-6 pt-6 pb-4">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-2xl font-bold tracking-tight text-balance">
                {t("request.dialogTitle", { title })}
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-md text-ink-2">{t("request.dialogLead")}</Dialog.Description>
            </div>
            <Dialog.Close className="lg-icon-btn lg-glass -mt-1 -mr-2" aria-label={t("common.close")}>
              <X aria-hidden="true" strokeWidth={1.8} />
            </Dialog.Close>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto border-t border-line-soft px-4 py-3">
            {seasons.isPending && (
              <p className="px-2 py-3 text-ink-3" role="status">
                {t("common.loading")}
              </p>
            )}
            {seasons.isError && <p className="px-2 py-3 text-ink-3">{t("request.seasonsFailed")}</p>}
            {seasons.data && (
              <fieldset className="grid gap-1">
                <legend className="sr-only">{t("request.dialogLead")}</legend>
                <label className="lg-check-row font-semibold" htmlFor={`${id}-all`}>
                  <input
                    id={`${id}-all`}
                    type="checkbox"
                    checked={all}
                    disabled={requestable.length === 0}
                    onChange={(e) => {
                      setAll(e.target.checked);
                      setMissing(false);
                    }}
                  />
                  {t("request.allSeasons")}
                </label>
                {listed.map((s) => {
                  const there = s.availability === "available";
                  const asked = s.availability === "pending" || s.availability === "processing";
                  const disabled = there || asked;
                  return (
                    <label key={s.number} className="lg-check-row" htmlFor={`${id}-s${s.number}`}>
                      <input
                        id={`${id}-s${s.number}`}
                        type="checkbox"
                        disabled={disabled}
                        checked={disabled || all || picked.has(s.number)}
                        onChange={(e) => {
                          setAll(false);
                          setMissing(false);
                          setPicked((prev) => {
                            const next = new Set(all ? requestable.map((r) => r.number) : prev);
                            if (e.target.checked) next.add(s.number);
                            else next.delete(s.number);
                            return next;
                          });
                        }}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium">{t("meta.season", { n: s.number })}</span>
                        <span className="block text-sm text-ink-3">{tn("request.episodes", s.episodes)}</span>
                      </span>
                      {there && <span className="lg-tag lg-tag-ok">{t("request.seasonInLibrary")}</span>}
                      {asked && <span className="lg-tag lg-tag-accent-soft">{t("request.seasonRequested")}</span>}
                    </label>
                  );
                })}
              </fieldset>
            )}
          </div>
          <footer className="grid gap-3 border-t border-line-soft px-6 pt-4 pb-6">
            {missing && (
              <p role="alert" className="lg-alert">
                <CircleAlert aria-hidden="true" strokeWidth={1.8} />
                <span>{t("request.noneChosen")}</span>
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2.5">
              <Dialog.Close className="lg-btn lg-btn-sm lg-btn-glass lg-glass">{t("common.cancel")}</Dialog.Close>
              <button
                type="button"
                className={cn("lg-btn lg-btn-sm lg-btn-primary")}
                disabled={create.isPending || !seasons.data || requestable.length === 0}
                onClick={submit}
              >
                {create.isPending ? t("request.sending") : t("request.send")}
              </button>
            </div>
          </footer>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
