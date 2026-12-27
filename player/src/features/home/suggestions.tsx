import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type PointerEvent, useEffect, useRef } from "react";
import type { Suggestion } from "../../../../src/player/contracts.ts";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { sized, srcSet } from "../../lib/image.ts";
import { Artwork } from "../../ui/artwork.tsx";
import { Row } from "../../ui/media.tsx";
import { rememberPreview, titlePreviewKey } from "../item/preview.ts";
import { titleQuery } from "../item/queries.ts";
import { CatalogPoster } from "../requests/catalog-card.tsx";
import { RequestButton } from "../requests/request-actions.tsx";

const ASK_AGAIN_MS = 2_000;

/**
 * What the start page suggests. The page never waits for it and says nothing when it fails. Below `home`, so whatever
 * brings the rows of the library up to date (something was watched) does the same here.
 */
export function useSuggestions() {
  const query = useQuery({
    queryKey: ["home", "suggestions"],
    queryFn: ({ signal }) => api.suggestions({ signal }),
    staleTime: 60_000,
    retry: false,
    refetchInterval: (q) => (q.state.data?.pending && q.state.status !== "error" ? ASK_AGAIN_MS : false),
  });
  const data = query.data;
  const rows = data ? [...data.because.map((b) => b.items), data.films, data.series, data.library] : [];
  return {
    data,
    any: rows.some((r) => r.length > 0),
    loading: query.isPending || (!query.isError && data?.pending === true),
  };
}

export function SuggestionRow({ title, items }: { title: string; items: Suggestion[] }) {
  if (items.length === 0) return null;
  return (
    <Row title={title}>
      {items.map((x) => (
        <SuggestionCard key={x.id ?? `${x.kind}-${x.tmdbId}`} item={x} />
      ))}
    </Row>
  );
}

const POINTED_MS = 250;

/**
 * Looks for a title once the mouse rests on it. Each one is a search through the add-ons, which refuse too many: so one
 * at a time, not for a pointer that only passes, and not for a finger, which touches the cards to scroll.
 */
function useSearchAhead(kind: string, tmdb: number | null) {
  const qc = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stop = () => clearTimeout(timer.current);
  useEffect(() => () => clearTimeout(timer.current), []);
  return {
    onPointerEnter: (e: PointerEvent) => {
      stop();
      if (e.pointerType !== "mouse" || tmdb === null) return;
      timer.current = setTimeout(() => {
        if (qc.isFetching({ queryKey: ["title"] }) === 0)
          void qc.prefetchQuery(titleQuery(kind, String(tmdb), { ahead: true }));
      }, POINTED_MS);
    },
    onPointerLeave: stop,
  };
}

const WIDTH = "w-[clamp(118px,13vw,176px)] shrink-0 snap-start";

export function SuggestionCard({
  item,
  className = WIDTH,
  sub,
  requested = false,
}: {
  item: Suggestion;
  className?: string;
  /** the line below the name, in place of the year */
  sub?: string | undefined;
  /** someone asked for it already */
  requested?: boolean;
}) {
  const { t } = useT();
  const kind = item.kind === "Series" ? "series" : "film";
  const ahead = useSearchAhead(kind, item.tmdbId);
  if (item.request && item.tmdbId !== null) {
    const title = {
      mediaType: item.kind === "Series" ? ("tv" as const) : ("movie" as const),
      tmdbId: item.tmdbId,
      title: item.name,
      year: item.year,
      overview: null,
      poster: item.poster,
      availability: requested ? ("pending" as const) : ("unknown" as const),
      libraryId: null,
    };
    return (
      <CatalogPoster title={title} className={className} sub={sub}>
        <div>
          <RequestButton title={title} />
        </div>
      </CatalogPoster>
    );
  }
  const inner = (
    <>
      <div
        data-title-art
        className="relative aspect-[2/3] overflow-hidden rounded-lg bg-surface-2 shadow-lg ring-1 ring-line-faint transition-transform duration-200 group-hover:scale-[1.03] motion-reduce:transition-none"
      >
        <Artwork
          src={sized(item.poster, 360)}
          srcSet={srcSet(item.poster, [240, 360, 480])}
          sizes="176px"
          name={item.name}
          sub={item.year ? String(item.year) : null}
          kind={item.kind === "Series" ? "series" : "film"}
        />
      </div>
      <p className="mt-2 truncate text-sm font-semibold">{item.name}</p>
      <p className="truncate text-xs text-ink-3">
        {sub || (item.year ?? (item.kind === "Series" ? t("meta.series") : ""))}
      </p>
    </>
  );
  const look = "group block rounded-lg outline-offset-4";
  return (
    <li className={className}>
      {item.id !== null ? (
        <Link
          to="/item/$id"
          params={{ id: item.id }}
          className={look}
          onClick={() => rememberPreview(item.id ?? "", item)}
        >
          {inner}
        </Link>
      ) : (
        <Link
          to="/title/$kind/$tmdb"
          params={{ kind, tmdb: String(item.tmdbId) }}
          className={look}
          preload={false}
          {...ahead}
          onClick={() => rememberPreview(titlePreviewKey(kind, String(item.tmdbId)), item)}
        >
          {inner}
        </Link>
      )}
    </li>
  );
}
