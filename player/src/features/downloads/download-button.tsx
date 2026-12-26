import { Download } from "lucide-react";
import { useT } from "../../i18n/index.ts";
import { cn } from "../../lib/cn.ts";
import { type DownloadTarget, useCanDownload, useDownloads } from "./store.ts";

/** Opens the dialog for one film or episode; `small` is the round one on an episode's card. */
export function DownloadButton({ target, small = false }: { target: DownloadTarget; small?: boolean }) {
  const { t } = useT();
  const ask = useDownloads((s) => s.ask);
  if (!useCanDownload()) return null;
  return (
    <button
      type="button"
      title={t("download.buttonTitle")}
      aria-label={small ? t("download.buttonOne", { title: target.title }) : undefined}
      className={cn(small ? "lg-icon-btn" : "lg-btn lg-btn-glass lg-glass")}
      onClick={() => ask(target)}
    >
      <Download aria-hidden="true" strokeWidth={1.8} />
      {!small && <span>{t("download.button")}</span>}
    </button>
  );
}
