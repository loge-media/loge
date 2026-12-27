import { ArrowLeft } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { MediaCard } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { sized, srcSet } from "../../lib/image.ts";
import { Artwork } from "../../ui/artwork.tsx";
import { episodeLabel } from "../../ui/media.tsx";
import { isBack } from "./remote.ts";

const SECONDS = 10;

/** After an episode: the next one, which starts by itself unless somebody says no. */
export function UpNext({
  next,
  onPlay,
  onSeries,
  onBack,
}: {
  next: MediaCard;
  onPlay: () => void;
  onSeries: () => void;
  onBack: () => void;
}) {
  const tr = useT();
  const { t } = tr;
  const [left, setLeft] = useState<number | null>(SECONDS);
  const card = useRef<HTMLDivElement>(null);
  const go = useRef(onPlay);
  const back = useRef(onBack);
  useEffect(() => {
    go.current = onPlay;
    back.current = onBack;
  });

  // The first button is what most want, by Enter, Space or a remote's OK.
  const focusFirst = () => card.current?.querySelector("button")?.focus({ preventScroll: true });
  useEffect(focusFirst, []);

  const counting = left !== null;
  useEffect(() => {
    if (!counting) return;
    const end = Date.now() + SECONDS * 1000;
    const timer = window.setInterval(() => {
      const rest = Math.ceil((end - Date.now()) / 1000);
      setLeft(Math.max(0, rest));
      if (rest > 0) return;
      window.clearInterval(timer);
      go.current();
    }, 250);
    return () => window.clearInterval(timer);
  }, [counting]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isBack(e) || (e.key === "Escape" && !document.fullscreenElement)) {
        e.preventDefault();
        back.current();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const all = [...(card.current?.querySelectorAll("button") ?? [])];
        const at = all.indexOf(document.activeElement as HTMLButtonElement);
        all[Math.min(all.length - 1, Math.max(0, at + (e.key === "ArrowRight" ? 1 : -1)))]?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const image = next.thumb ?? next.backdrop;
  return (
    <section
      aria-label={t("player.next")}
      className="absolute inset-0 grid place-items-center overflow-y-auto bg-black p-[max(24px,env(safe-area-inset-top))_max(24px,env(safe-area-inset-right))_max(24px,env(safe-area-inset-bottom))_max(24px,env(safe-area-inset-left))]"
    >
      <div aria-hidden="true" data-window-bar className="lg-window-edge" />
      <button
        type="button"
        aria-label={t("player.back")}
        onClick={onBack}
        className="lg-icon-btn lg-window-back absolute top-[max(16px,env(safe-area-inset-top))] left-4"
      >
        <ArrowLeft aria-hidden="true" />
      </button>
      <div ref={card} className="flex w-full max-w-[440px] flex-col items-center gap-5 text-center">
        <div className="relative aspect-video w-[min(100%,71vh)] overflow-hidden rounded-xl bg-surface-2 shadow-lg ring-1 ring-line-faint">
          <Artwork
            src={sized(image, 640)}
            srcSet={srcSet(image, [400, 640, 960])}
            sizes="440px"
            name={next.name}
            sub={episodeLabel(next, tr)}
            kind="series"
            wide
          />
        </div>
        <div>
          <p className="text-sm text-ink-2">{[next.seriesName, episodeLabel(next, tr)].filter(Boolean).join(" · ")}</p>
          <p className="mt-1 text-xl font-semibold text-balance">{next.name}</p>
        </div>
        <div className="flex flex-wrap justify-center gap-3">
          <button type="button" className="lg-btn lg-btn-primary" onClick={onPlay}>
            {t("player.next")}
          </button>
          <button type="button" className="lg-btn lg-btn-glass lg-glass" onClick={onSeries}>
            {t("player.toSeries")}
          </button>
        </div>
        {/* Always there, so that nothing moves when it goes. */}
        <p className="flex min-h-11 items-center gap-1 text-sm text-ink-2 tabular-nums">
          {counting && (
            <>
              <span>{t("player.nextIn", { n: left })}</span>
              <button
                type="button"
                className="min-h-11 px-2 font-semibold text-white underline underline-offset-4"
                onClick={() => {
                  setLeft(null);
                  focusFirst();
                }}
              >
                {t("player.nextCancel")}
              </button>
            </>
          )}
        </p>
      </div>
    </section>
  );
}
