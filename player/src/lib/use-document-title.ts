import { useEffect } from "react";
import { useT } from "../i18n/index.ts";

/** "Films · Loge"; Start keeps the bare name. */
export function useDocumentTitle(page?: string): void {
  const { t } = useT();
  useEffect(() => {
    document.title = page ? t("app.title", { page }) : t("app.name");
  }, [page, t]);
}
