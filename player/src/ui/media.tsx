import { Link } from "@tanstack/react-router";
import { Heart, Play } from "lucide-react";
import type { ReactNode } from "react";
import type { MediaCard } from "../../../src/player/contracts.ts";
import { rememberPreview } from "../features/item/preview.ts";
import { useT } from "../i18n/index.ts";
import type { Translator } from "../i18n/translate.ts";
import { cn } from "../lib/cn.ts";
import { formatNumber, formatRuntime } from "../lib/format.ts";
import { sized, srcSet } from "../lib/image.ts";
import { Artwork } from "./artwork.tsx";
import { posterImage } from "./poster-image.ts";

/** A titled horizontal row that scrolls sideways. */
export function Row({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section aria-label={title} className="min-w-0">
      <div className="mb-3 flex items-baseline justify-between gap-4 pr-(--lg-gutter-r) pl-(--lg-gutter-l)">
        <h2 className="text-2xl font-bold tracking-tight">{title}</h2>
        {aside && (
          <span data-arrows="aside" className="contents">
            {aside}
          </span>
        )}
      </div>
      <ul className="lg-row -mt-1.5 flex snap-x scroll-pr-(--lg-gutter-r) scroll-pl-(--lg-gutter-l) gap-3 overflow-x-auto pt-1.5 pr-(--lg-gutter-r) pb-2 pl-(--lg-gutter-l)">
        {children}
      </ul>
    </section>
  );
}

function Progress({ value }: { value: number | null }) {
  if (value == null || value <= 0) return null;
  return (
    <div className="absolute inset-x-2 bottom-2 h-1 overflow-hidden rounded-pill bg-track" aria-hidden="true">
      <div className="h-full rounded-pill bg-accent" style={{ width: `${Math.round(value * 100)}%` }} />
    </div>
  );
}

/** "2024 · 1 h 52 min · 12" */
export function metaLine(
  item: Pick<MediaCard, "year" | "runtimeMin" | "kind" | "officialRating">,
  tr: Translator,
): string {
  const parts: string[] = [];
  if (item.year) parts.push(String(item.year));
  if (item.kind === "Series") parts.push(tr.t("meta.series"));
  else if (item.runtimeMin) parts.push(formatRuntime(item.runtimeMin, tr));
  if (item.officialRating) parts.push(item.officialRating);
  return parts.join(" · ");
}

/** "S1 · E2" for an episode, or null. */
export function episodeLabel(item: Pick<MediaCard, "season" | "episode">, { t }: Translator): string | null {
  if (item.season == null || item.episode == null) return null;
  return t("meta.episode", { season: item.season, episode: item.episode });
}

/** The line under an episode's title: "S1 · E2 · Name". */
export function episodeLine(item: Pick<MediaCard, "season" | "episode" | "name">, tr: Translator): string {
  return [episodeLabel(item, tr), item.name].filter(Boolean).join(" · ");
}

export function ratingText(rating: number): string {
  return formatNumber(rating, 1);
}

/** 2:3 poster linking to the detail page. */
/** `preload={false}` for titles that only opening puts into Jellyfin: pointing at them must not. */
export function PosterCard({
  item,
  className,
  sub,
  preload = "intent",
}: {
  item: MediaCard;
  /** the line below the name, in place of the year */
  sub?: string | undefined;
  className?: string;
  preload?: "intent" | false;
}) {
  const tr = useT();
  return (
    <li className={cn("w-[clamp(118px,13vw,176px)] shrink-0 snap-start", className)}>
      <Link
        to="/item/$id"
        params={{ id: item.id }}
        preload={preload}
        onClick={() => rememberPreview(item.id, item)}
        className="group block rounded-lg outline-offset-4"
      >
        <div
          data-title-art
          className="relative aspect-[2/3] overflow-hidden rounded-lg bg-surface-2 shadow-lg ring-1 ring-line-faint transition-transform duration-200 group-hover:scale-[1.03] motion-reduce:transition-none"
        >
          <Artwork
            {...posterImage(item.poster)}
            name={item.name}
            sub={item.year ? String(item.year) : null}
            kind={item.kind === "Series" ? "series" : "film"}
          />
          {item.favorite && (
            <span className="absolute top-2 right-2 grid size-6 place-items-center rounded-pill bg-surface-scrim">
              <Heart role="img" aria-label={tr.t("card.favourite")} className="size-3.5 fill-keep text-keep" />
            </span>
          )}
          <Progress value={item.progress} />
        </div>
        <p className="mt-2 truncate text-sm font-semibold">{item.name}</p>
        <p className="truncate text-xs text-ink-3">
          {sub || (item.year ?? (item.kind === "Series" ? tr.t("meta.series") : ""))}
        </p>
      </Link>
    </li>
  );
}

/** 16:9 card for "continue watching" and episodes; goes straight to the player when `play` is set. */
/** `inSeries`: on the series' own page the episode's name leads and the series name is left out. */
export function WideCard({
  item,
  play = false,
  inSeries = false,
  action,
}: {
  item: MediaCard;
  play?: boolean;
  inSeries?: boolean;
  /** round buttons beside the title */
  action?: ReactNode | ReactNode[];
}) {
  const tr = useT();
  const actions = [action].flat().filter(Boolean).length;
  const room = actions > 1 ? "pr-24" : actions === 1 && "pr-12";
  const image = item.thumb ?? item.backdrop;
  const isEpisode = item.kind === "Episode";
  const title = isEpisode && !inSeries ? (item.seriesName ?? item.name) : item.name;
  const sub = isEpisode ? (inSeries ? episodeLabel(item, tr) : episodeLine(item, tr)) : metaLine(item, tr);
  const inner = (
    <>
      <div
        data-title-art
        className="relative aspect-video overflow-hidden rounded-lg bg-surface-2 shadow-lg ring-1 ring-line-faint"
      >
        <Artwork
          src={sized(image, 640)}
          srcSet={srcSet(image, [400, 640, 960])}
          sizes="(max-width: 640px) 70vw, 340px"
          name={title}
          sub={isEpisode ? episodeLabel(item, tr) : item.year ? String(item.year) : null}
          kind={item.kind === "Movie" ? "film" : "series"}
          wide
          className="transition-transform duration-300 group-hover:scale-[1.03] motion-reduce:transition-none"
        />
        {play && (
          <span className="absolute inset-0 grid place-items-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            <span className="grid size-12 place-items-center rounded-pill bg-white text-on-light shadow-lg">
              <Play aria-hidden="true" className="ml-0.5 size-5 fill-current" />
            </span>
          </span>
        )}
        <Progress value={item.progress} />
      </div>
      <p className={cn("mt-2 truncate text-sm font-semibold", room)}>{title}</p>
      <p className={cn("truncate text-xs text-ink-3", room)}>{sub}</p>
    </>
  );
  return (
    <li className="relative w-[clamp(240px,26vw,340px)] shrink-0 snap-start">
      {play ? (
        <Link to="/watch/$id" params={{ id: item.id }} className="group block rounded-lg outline-offset-4">
          {inner}
        </Link>
      ) : (
        <Link
          to="/item/$id"
          params={{ id: item.id }}
          onClick={() => rememberPreview(item.id, item)}
          className="group block rounded-lg outline-offset-4"
        >
          {inner}
        </Link>
      )}
      {actions > 0 && (
        <div data-arrows="skip" className="absolute right-0 -bottom-1 flex">
          {action}
        </div>
      )}
    </li>
  );
}

/** Skeleton row while loading. */
export function RowSkeleton({ wide = false }: { wide?: boolean }) {
  return (
    <div className="flex gap-3 overflow-hidden pl-(--lg-gutter-l)" aria-hidden="true">
      {Array.from({ length: 8 }, (_, i) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton
          key={i}
          className={cn(
            "shrink-0 animate-pulse rounded-lg bg-surface-2 motion-reduce:animate-none",
            wide ? "aspect-video w-[clamp(240px,26vw,340px)]" : "aspect-[2/3] w-[clamp(118px,13vw,176px)]",
          )}
        />
      ))}
    </div>
  );
}

/** A grid of posters (library, search). */
/** `busy`: something else is about to take the place of these. */
export function PosterGrid({ children, busy = false }: { children: ReactNode; busy?: boolean }) {
  return (
    <ul
      aria-busy={busy || undefined}
      className="grid grid-cols-[repeat(auto-fill,minmax(clamp(104px,28vw,168px),1fr))] gap-x-3 gap-y-5"
    >
      {children}
    </ul>
  );
}

/** Stand-ins in a `PosterGrid`, as high as the cards that take their place. */
export function PosterSkeletons({ count }: { count: number }) {
  return Array.from({ length: count }, (_, i) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: static skeleton
    <li key={`sk-${i}`} aria-hidden="true">
      <div className="aspect-[2/3] animate-pulse rounded-lg bg-surface-2 motion-reduce:animate-none" />
      <p className="mt-2 text-sm">&nbsp;</p>
      <p className="text-xs">&nbsp;</p>
    </li>
  ));
}
