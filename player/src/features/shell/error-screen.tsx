import { useRouter } from "@tanstack/react-router";
import { RotateCw, TriangleAlert, WifiOff } from "lucide-react";
import { useEffect } from "react";
import { useT } from "../../i18n/index.ts";
import { logClientError, stackOf } from "../../lib/client-log.ts";
import { isOffline } from "../../lib/errors.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { Screen } from "./screen.tsx";

/** Shown when a page can't load: no connection to Loge, or an unexpected error. */
export function ErrorScreen({ error }: { error: unknown }) {
  const { t } = useT();
  const router = useRouter();
  const offline = isOffline(error);
  useDocumentTitle(offline ? t("errorScreen.offlineTitle") : t("errorScreen.title"));

  useEffect(() => {
    if (!offline) logClientError("error", error instanceof Error ? error.message : String(error), stackOf(error));
  }, [error, offline]);

  return (
    <Screen
      icon={offline ? WifiOff : TriangleAlert}
      title={offline ? t("errorScreen.offlineTitle") : t("errorScreen.title")}
      actions={
        <button type="button" className="lg-btn lg-btn-primary" onClick={() => void router.invalidate()}>
          <RotateCw aria-hidden="true" strokeWidth={2} />
          {t("common.retry")}
        </button>
      }
    >
      {offline ? t("errorScreen.offlineBody") : t("errorScreen.body")}
    </Screen>
  );
}
