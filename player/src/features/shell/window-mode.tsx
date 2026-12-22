import { panelUrl } from "../../../../web/src/lib/edition.ts";
import { useT } from "../../i18n/index.ts";

/** Loge Desktop: between the player and the panel, which has the same switch at the same place. Elsewhere nothing. */
export function WindowMode() {
  const { t } = useT();
  if (!panelUrl) return null;
  return (
    <nav aria-label="Loge" id="mode" className="lg-mode">
      <a href="/" aria-current>
        {t("mode.watch")}
      </a>
      <a href={panelUrl}>{t("mode.settings")}</a>
    </nav>
  );
}
