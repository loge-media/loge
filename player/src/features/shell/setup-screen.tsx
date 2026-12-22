import { useQueryClient } from "@tanstack/react-query";
import { Hourglass, RotateCw } from "lucide-react";
import { useEffect } from "react";
import { useT } from "../../i18n/index.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { configQueryOptions } from "./config.ts";
import { Screen } from "./screen.tsx";

const POLL_MS = 10_000;

/** `/api/config` says `configured: false`: the controller has not sent the player its settings yet. */
export function SetupScreen() {
  const { t } = useT();
  const qc = useQueryClient();
  useDocumentTitle(t("setup.title"));
  useEffect(() => {
    const timer = setInterval(() => void qc.invalidateQueries({ queryKey: configQueryOptions.queryKey }), POLL_MS);
    return () => clearInterval(timer);
  }, [qc]);
  return (
    <Screen
      icon={Hourglass}
      title={t("setup.title")}
      actions={
        <button
          type="button"
          className="lg-btn lg-btn-glass lg-glass"
          onClick={() => void qc.invalidateQueries({ queryKey: configQueryOptions.queryKey })}
        >
          <RotateCw aria-hidden="true" strokeWidth={2} />
          {t("setup.check")}
        </button>
      }
    >
      {t("setup.body")}
    </Screen>
  );
}
