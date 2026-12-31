import { Dialog } from "@base-ui/react/dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleAlert, Trash2, X } from "lucide-react";
import { useEffect, useRef } from "react";
import type { Download } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { errorText } from "../../lib/errors.ts";
import { sized } from "../../lib/image.ts";
import { resolutionLabel } from "../item/labels.ts";
import { useToast } from "../shell/toast-store.ts";
import { downloadTitle, forService, sizeLabel, stateLabel } from "./labels.ts";
import { saveFile } from "./start.ts";
import { downloadsQuery, unfinished, useDownloads } from "./store.ts";

/** This user's downloads: what is being converted, and what can be saved. */
export function DownloadsList() {
  const tr = useT();
  const { t } = tr;
  const open = useDownloads((s) => s.listOpen);
  const showList = useDownloads((s) => s.showList);
  const qc = useQueryClient();
  const downloads = useQuery(downloadsQuery(open));
  useReadyToast(downloads.data?.downloads, open);
  const remove = useMutation({
    mutationFn: api.removeDownload,
    onSettled: () => qc.invalidateQueries({ queryKey: ["downloads"] }),
  });
  const error = remove.error ?? downloads.error;
  const list = downloads.data?.downloads ?? [];

  return (
    <Dialog.Root open={open} onOpenChange={showList}>
      <Dialog.Portal>
        <Dialog.Backdrop className="lg-backdrop" />
        <Dialog.Popup className="lg-dialog lg-popover">
          <header className="flex items-start gap-4 px-6 pt-6 pb-4">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-2xl font-bold tracking-tight">{t("download.list")}</Dialog.Title>
              <Dialog.Description className="mt-1 text-md text-ink-2">{t("download.listLead")}</Dialog.Description>
            </div>
            <Dialog.Close className="lg-icon-btn lg-glass -mt-1 -mr-2" aria-label={t("common.close")}>
              <X aria-hidden="true" strokeWidth={1.8} />
            </Dialog.Close>
          </header>
          <div className="overflow-y-auto border-t border-line-soft px-6 pt-5 pb-7">
            {error && (
              <p role="alert" className="lg-alert mb-4">
                <CircleAlert aria-hidden="true" strokeWidth={1.8} />
                <span>{errorText(error, tr)}</span>
              </p>
            )}
            {downloads.data && list.length === 0 && <p className="text-md text-ink-3">{t("download.none")}</p>}
            <ul className="grid grid-cols-1 gap-2">
              {list.map((d) => (
                <Line key={d.id} download={d} busy={remove.isPending} onRemove={() => remove.mutate(d.id)} />
              ))}
            </ul>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Line({ download: d, busy, onRemove }: { download: Download; busy: boolean; onRemove: () => void }) {
  const tr = useT();
  const { t } = tr;
  const title = downloadTitle(d, tr);
  const what = [d.maxBitrate === null ? t("quality.original") : null, resolutionLabel(d.height), sizeLabel(d, tr)];
  return (
    <li className="grid grid-cols-1 gap-3 rounded-xl bg-surface-2 p-3.5 shadow-[inset_0_0_0_1px_var(--lg-line-faint)]">
      <div className="flex items-center gap-3.5">
        {d.item.poster && (
          <img
            src={sized(d.item.poster, 120)}
            alt=""
            className="aspect-[2/3] w-10 shrink-0 rounded-sm bg-surface-3 object-cover"
          />
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate text-md font-semibold">{title}</p>
          <p className="text-sm text-ink-3">{what.filter(Boolean).join(" · ")}</p>
          <p className={cn("text-sm", d.state === "failed" ? "text-keep" : "text-ink-2")}>{stateLabel(d, tr)}</p>
        </div>
        {d.state === "ready" && (
          <button
            type="button"
            className="lg-btn lg-btn-sm lg-btn-primary shadow-none"
            aria-label={t("download.saveOne", { title })}
            onClick={() => saveFile(d)}
          >
            {t("download.save")}
          </button>
        )}
        <button
          type="button"
          className="lg-icon-btn -mr-1.5"
          disabled={busy}
          title={t(unfinished(d) ? "download.cancel" : "download.remove")}
          aria-label={t(unfinished(d) ? "download.cancelOne" : "download.removeOne", { title })}
          onClick={onRemove}
        >
          {unfinished(d) ? <X aria-hidden="true" strokeWidth={1.8} /> : <Trash2 aria-hidden="true" strokeWidth={1.8} />}
        </button>
      </div>
      {unfinished(d) && !forService(d) && (
        <div
          role="progressbar"
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.floor(d.progress * 100)}
          className="h-1.5 overflow-hidden rounded-pill bg-surface-5"
        >
          <div
            className="h-full rounded-pill bg-accent transition-[width] duration-500 motion-reduce:transition-none"
            style={{ width: `${d.progress * 100}%` }}
          />
        </div>
      )}
    </li>
  );
}

/** Says so when a file is ready or has failed while its user does something else on the page. */
function useReadyToast(list: Download[] | undefined, inView: boolean): void {
  const tr = useT();
  const waiting = useRef(new Set<string>());
  useEffect(() => {
    if (!list) return;
    const done = list.filter((d) => waiting.current.has(d.id) && !unfinished(d));
    waiting.current = new Set(list.filter(unfinished).map((d) => d.id));
    const d = done[0];
    if (!d || inView) return;
    const title = downloadTitle(d, tr);
    if (d.state === "failed") useToast.getState().show({ text: `${title}: ${stateLabel(d, tr)}` });
    else
      useToast.getState().show({
        text: tr.t("download.readyToast", { title }),
        action: { label: tr.t("download.save"), run: () => saveFile(d) },
        sticky: true,
      });
  }, [list, inView, tr]);
}
