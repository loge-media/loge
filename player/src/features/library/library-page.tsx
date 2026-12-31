import { useInfiniteQuery } from "@tanstack/react-query";
import { Film, LoaderCircle, Tv } from "lucide-react";
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { LibraryKind, LibrarySort, MediaCard } from "../../../../src/player/contracts.ts";
import { desktop } from "../../../../web/src/lib/edition.ts";
import type { MessageKey } from "../../i18n/en.ts";
import { useT } from "../../i18n/index.ts";
import { cn } from "../../lib/cn.ts";
import { useFailure } from "../../lib/use-failure.ts";
import { EmptyState, Failed } from "../../ui/empty-state.tsx";
import { PosterCard, PosterGrid, PosterSkeletons } from "../../ui/media.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { firstScreen } from "../../ui/poster-image.ts";
import { useLibraryAhead } from "./ahead.ts";
import { DEFAULT_SORT, libraryQuery, staysFor, tooOld, uniqueItems } from "./queries.ts";

const SORTS: Array<[LibrarySort, MessageKey]> = [
  ["added", "sort.added"],
  ["name", "sort.name"],
  ["year", "sort.year"],
  ["rating", "sort.rating"],
];

const SKELETON = 18;

const NOTHING: MediaCard[] = [];
/** A card of a list that has not changed is not worked out again. */
const Card = memo(PosterCard);

export function LibraryPage({
  userId,
  kind,
  title,
  sort = DEFAULT_SORT,
  onSort,
}: {
  userId: string;
  kind: LibraryKind;
  title: string;
  sort: LibrarySort | undefined;
  onSort: (sort: LibrarySort) => void;
}) {
  const { t, tn } = useT();
  const query = useInfiniteQuery({
    ...libraryQuery(userId, kind, sort),
    placeholderData: (previous, from) => {
      if (!from || !staysFor(userId, kind, from.queryKey)) return undefined;
      const unconfirmed = from.state.fetchStatus !== "idle" && tooOld(from.state.dataUpdatedAt);
      return unconfirmed ? undefined : previous;
    },
  });
  // The next order is on its way, and the list on the screen is still the last one.
  const changing = query.isPlaceholderData;
  const [opened, setOpened] = useState(() => ({ sort, at: Date.now() }));
  // The button answers the tap by itself; the address and the list follow it.
  const [picked, setPicked] = useState(sort);
  if (opened.sort !== sort) {
    setOpened({ sort, at: Date.now() });
    setPicked(sort);
  }
  const waiting = changing || picked !== sort;
  const old = !changing && tooOld(query.dataUpdatedAt, opened.at);
  const unconfirmed = old && query.isSuccess;
  const known = useMemo(() => uniqueItems(query.data?.pages ?? []), [query.data]);
  const items = old ? NOTHING : known;
  const total = old ? undefined : query.data?.pages[0]?.total;
  // What one sees at first is drawn at once and the others right after, so a tap is answered without them.
  const [screen] = useState(() => firstScreen(window.innerWidth, window.innerHeight) + 3);
  const later = useDeferredValue(items, NOTHING);
  const first = items.slice(0, screen);
  const ids = new Set(first.map((x) => x.id));
  const others = later[0]?.id === items[0]?.id ? later.slice(screen).filter((x) => !ids.has(x.id)) : NOTHING;
  useLibraryAhead(
    userId,
    SORTS.filter(([value]) => value !== sort).map(([value]) => ({ kind, sort: value })),
    { ready: query.isSuccess && !query.isFetching, soon: true },
  );

  const sentinel = useRef<HTMLDivElement>(null);
  const { isFetching, isFetchingNextPage, fetchNextPage } = query;
  /** The next page did not come: scrolling does not ask again, or a list at its end would do so without a pause. */
  const endMissing = query.isFetchNextPageError;
  const failure = useFailure(`${userId} ${kind} ${sort}`, query, () =>
    endMissing ? fetchNextPage({ cancelRefetch: false }) : query.refetch({ cancelRefetch: false }),
  );
  const hasNextPage = query.hasNextPage && !changing && !old && !endMissing;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage) return;
    const io = new IntersectionObserver(
      (entries) => {
        // not while the list is being confirmed: the next page would take the place of that
        if (entries.some((e) => e.isIntersecting) && !isFetching) void fetchNextPage();
      },
      { rootMargin: "800px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetching, fetchNextPage]);

  return (
    <>
      <PageHeader title={title}>
        <fieldset className="mt-4 flex flex-wrap items-center gap-2">
          <legend className="sr-only">{t("library.sort")}</legend>
          {SORTS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={picked === value}
              onClick={() => {
                if (value === picked) return;
                setPicked(value);
                // Drawn first: a list that is there already comes so fast that the button would wait for its cards.
                requestAnimationFrame(() => setTimeout(() => onSort(value)));
              }}
              className={cn("lg-btn lg-btn-sm relative", picked === value ? "lg-btn-primary" : "lg-btn-glass lg-glass")}
            >
              <span className={cn(waiting && picked === value && "opacity-30")}>{t(label)}</span>
              {waiting && picked === value && (
                <LoaderCircle
                  aria-hidden="true"
                  className="absolute inset-0 m-auto animate-spin motion-reduce:animate-none"
                />
              )}
            </button>
          ))}
          {total != null && <span className="text-sm text-ink-3 sm:ml-2">{tn("library.count", total)}</span>}
        </fieldset>
      </PageHeader>
      <div data-start className="pr-(--lg-gutter-r) pb-12 pl-(--lg-gutter-l)">
        {failure.error !== null && !endMissing && (
          <Failed onRetry={failure.retry} className="mb-5">
            {t("library.unreachable")}
          </Failed>
        )}
        {total === 0 ? (
          <EmptyState
            icon={kind === "films" ? Film : Tv}
            title={kind === "films" ? t("library.emptyFilms") : t("library.emptySeries")}
            shape="poster"
          >
            {t(desktop ? "library.emptyBodyDesktop" : "library.emptyBody")}
          </EmptyState>
        ) : (
          <PosterGrid busy={changing}>
            {[...first, ...others].map((item) => (
              <Card key={item.id} item={item} className="w-auto" />
            ))}
            {others.length === 0 && items.length > screen && <PosterSkeletons count={items.length - screen} />}
            {/* a kept list that is not confirmed yet holds its place, so going back ends where one was */}
            {((query.isPending && failure.error === null) || unconfirmed || (isFetchingNextPage && !failure.quiet)) && (
              <PosterSkeletons count={unconfirmed ? known.length : SKELETON} />
            )}
          </PosterGrid>
        )}
        {endMissing && (
          <Failed onRetry={failure.retry} className="mt-8">
            {t("library.unreachable")}
          </Failed>
        )}
      </div>
      <div ref={sentinel} aria-hidden="true" />
    </>
  );
}
