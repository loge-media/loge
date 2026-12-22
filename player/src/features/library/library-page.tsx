import { useInfiniteQuery } from "@tanstack/react-query";
import { Film, Tv } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { LIBRARY_PAGE_SIZE, type LibraryKind, type LibrarySort } from "../../../../src/player/contracts.ts";
import { desktop } from "../../../../web/src/lib/edition.ts";
import type { MessageKey } from "../../i18n/en.ts";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { EmptyState } from "../../ui/empty-state.tsx";
import { PosterCard, PosterGrid } from "../../ui/media.tsx";
import { PageHeader } from "../../ui/page-header.tsx";

const SORTS: Array<[LibrarySort, MessageKey]> = [
  ["added", "sort.added"],
  ["name", "sort.name"],
  ["year", "sort.year"],
  ["rating", "sort.rating"],
];

const SKELETON = Array.from({ length: 18 }, (_, i) => `sk-${i}`);

export function LibraryPage({ kind, title }: { kind: LibraryKind; title: string }) {
  const { t, tn } = useT();
  const [sort, setSort] = useState<LibrarySort>("added");
  const query = useInfiniteQuery({
    queryKey: ["library", kind, sort],
    queryFn: ({ pageParam, signal }) => api.library(kind, sort, pageParam, { signal }),
    initialPageParam: 0,
    getNextPageParam: (last) => {
      const next = last.start + LIBRARY_PAGE_SIZE;
      return next < last.total ? next : undefined;
    },
    staleTime: 60_000,
  });
  const items = query.data?.pages.flatMap((p) => p.items) ?? [];
  const total = query.data?.pages[0]?.total;

  const sentinel = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && !isFetchingNextPage) void fetchNextPage();
      },
      { rootMargin: "800px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  return (
    <>
      <PageHeader title={title}>
        <fieldset className="mt-4 flex flex-wrap items-center gap-2">
          <legend className="sr-only">{t("library.sort")}</legend>
          {SORTS.map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={sort === value}
              onClick={() => setSort(value)}
              className={cn("lg-btn lg-btn-sm", sort === value ? "lg-btn-primary" : "lg-btn-glass lg-glass")}
            >
              {t(label)}
            </button>
          ))}
          {total != null && <span className="text-sm text-ink-3 sm:ml-2">{tn("library.count", total)}</span>}
        </fieldset>
      </PageHeader>
      <div className="pr-(--lg-gutter-r) pb-12 pl-(--lg-gutter-l)">
        {query.isError && <p className="text-ink-3">{t("library.unreachable")}</p>}
        {total === 0 ? (
          <EmptyState
            icon={kind === "films" ? Film : Tv}
            title={kind === "films" ? t("library.emptyFilms") : t("library.emptySeries")}
            shape="poster"
          >
            {t(desktop ? "library.emptyBodyDesktop" : "library.emptyBody")}
          </EmptyState>
        ) : (
          <PosterGrid>
            {items.map((item) => (
              <PosterCard key={item.id} item={item} className="w-auto" />
            ))}
            {(query.isPending || isFetchingNextPage) &&
              SKELETON.map((k) => (
                <li
                  key={k}
                  aria-hidden="true"
                  className="aspect-[2/3] animate-pulse rounded-lg bg-surface-2 motion-reduce:animate-none"
                />
              ))}
          </PosterGrid>
        )}
      </div>
      <div ref={sentinel} aria-hidden="true" />
    </>
  );
}
