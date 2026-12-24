import { panelUrl } from "../../../../web/src/lib/edition.ts";
import { useT } from "../../i18n/index.ts";

/** Loge Desktop: between the player and the panel, which has the same switch at the same place. Elsewhere nothing. */
export function WindowMode() {
  const { t } = useT();
  if (!panelUrl) return null;
  // set by the panel on the way here (web/src/lib/updates.ts): an update to look at
  const news = /(?:^|; )loge-news=1/.test(document.cookie);
  return (
    <nav aria-label="Loge" id="mode" className="lg-mode">
      <a href="/" aria-current>
        {t("mode.watch")}
      </a>
      <a href={panelUrl}>
        {t("mode.settings")}
        {news ? <span className="lg-news" role="img" aria-label={t("mode.news")} /> : null}
      </a>
    </nav>
  );
}
