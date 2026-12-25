import { useT } from "../../i18n/index.ts";
import { sized } from "../../lib/image.ts";
import type { Preview } from "./preview.ts";

/** A title's page before its details are there: what the card showed, at the place where the page will have it. */
export function PreviewPage({ preview }: { preview: Preview | undefined }) {
  const { t } = useT();
  return (
    <section
      aria-busy="true"
      className="relative isolate flex min-h-[clamp(460px,72vh,760px)] items-end pt-[calc(160px+var(--lg-topbar-inset))] pr-(--lg-gutter-r) pb-8 pl-(--lg-gutter-l)"
    >
      <div className="absolute inset-0 -z-10 overflow-hidden">
        {preview?.backdrop ? (
          <img
            src={sized(preview.backdrop, 1920, 78)}
            alt=""
            className="absolute inset-0 size-full object-cover object-[70%_20%]"
          />
        ) : preview?.poster ? (
          <img
            src={sized(preview.poster, 360)}
            alt=""
            className="absolute inset-0 size-full scale-110 object-cover opacity-60 blur-2xl"
          />
        ) : null}
        <div className="lg-hero-scrim" />
      </div>
      <div className="max-w-[680px]">
        {preview && (
          <h1 className="text-display leading-[1.02] font-black tracking-tighter text-balance">{preview.name}</h1>
        )}
        {preview?.year && <p className="mt-4 text-sm text-ink-2">{preview.year}</p>}
        <p role="status" className="mt-6 animate-pulse text-ink-3 motion-reduce:animate-none">
          {t("common.loading")}
        </p>
      </div>
    </section>
  );
}
