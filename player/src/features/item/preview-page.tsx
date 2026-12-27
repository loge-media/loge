import { useT } from "../../i18n/index.ts";
import type { Preview } from "./preview.ts";
import { TITLE_HEAD, TitleName } from "./title-picture.tsx";

/**
 * The head of a title's page before its details are there: what the card showed, at the place where the page will have
 * it, and room for the lines and the button that come. The picture is the page's (`TitlePicture`).
 */
export function PreviewPage({ preview }: { preview: Preview | undefined }) {
  const { t } = useT();
  return (
    <section aria-busy="true" className={TITLE_HEAD}>
      <div className="w-full max-w-[680px]">
        {preview && <TitleName name={preview.name} logo={preview.logo} />}
        <p className="mt-4 min-h-5 text-sm text-ink-2">{preview?.year}</p>
        <div aria-hidden="true" className="animate-pulse motion-reduce:animate-none">
          <div className="mt-3 grid max-w-[62ch] gap-3 py-1.5">
            <div className="h-3 rounded-sm bg-surface-5" />
            <div className="h-3 rounded-sm bg-surface-5" />
            <div className="h-3 w-3/5 rounded-sm bg-surface-5" />
          </div>
          <div className="mt-6 h-(--lg-control-h) rounded-pill bg-surface-5 sm:w-44" />
        </div>
        <p role="status" className="sr-only">
          {t("common.loading")}
        </p>
      </div>
    </section>
  );
}
