import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, History as HistoryIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { HistoryEntry, Me } from "../../../../src/player/contracts.ts";
import { desktop } from "../../../../web/src/lib/edition.ts";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { errorText } from "../../lib/errors.ts";
import { formatNumber, formatTime } from "../../lib/format.ts";
import { sized, srcSet } from "../../lib/image.ts";
import { useFailure } from "../../lib/use-failure.ts";
import { Artwork } from "../../ui/artwork.tsx";
import { EmptyState, Failed } from "../../ui/empty-state.tsx";
import { episodeLine } from "../../ui/media.tsx";
import { PageHeader } from "../../ui/page-header.tsx";
import { ClearHistory } from "./clear-history.tsx";
import { byDay } from "./days.ts";

/** Who watched what. The server decides whose there is to see (docs/player.md §2.7i). */
export function HistoryPage({
  me,
  person,
  onPerson,
}: {
  me: Me;
  person: string | null;
  onPerson: (id: string | null) => void;
}) {
  const tr = useT();
  const { t } = tr;
  const query = useInfiniteQuery({
    // below `home`: once something was watched, that is asked for anew
    queryKey: ["home", "history", person],
    queryFn: ({ pageParam, signal }) => api.history(person, pageParam, { signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next ?? undefined,
  });
  const entries = query.data?.pages.flatMap((p) => p.entries) ?? [];
  const people = query.data?.pages[0]?.people ?? [];
  const more = useMore(query);
  const failure = useFailure(person ?? "", query, () =>
    query.isFetchNextPageError
      ? query.fetchNextPage({ cancelRefetch: false })
      : query.refetch({ cancelRefetch: false }),
  );
  const mine = entries.some((e) => e.person.id === me.userId) || people.some((p) => p.id === me.userId);

  return (
    <>
      <PageHeader title={t("history.title")}>
        <p className="mt-2 max-w-[60ch] text-md text-pretty text-ink-2">
          {t(desktop ? "history.leadDesktop" : me.isAdmin ? "history.lead" : "history.leadMember")}
        </p>
        <div className="mt-4 flex flex-wrap items-center gap-2">
          {(people.length > 1 || person !== null) && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="sr-only">{t("history.person")}</legend>
              {[{ id: null, name: t("history.everybody") }, ...people].map((p) => (
                <button
                  key={p.id ?? "all"}
                  type="button"
                  aria-pressed={person === p.id}
                  onClick={() => onPerson(p.id)}
                  className={cn("lg-btn lg-btn-sm", person === p.id ? "lg-btn-primary" : "lg-btn-glass lg-glass")}
                >
                  {p.name}
                </button>
              ))}
            </fieldset>
          )}
          {mine && <ClearHistory />}
        </div>
      </PageHeader>
      <div
        data-start
        data-empty={query.isSuccess ? "" : undefined}
        className="grid grid-cols-1 gap-8 pr-(--lg-gutter-r) pb-12 pl-(--lg-gutter-l)"
      >
        {failure.error !== null && entries.length === 0 && (
          <Failed onRetry={failure.retry}>{errorText(failure.error, tr)}</Failed>
        )}
        {query.isPending && failure.error === null && <Skeleton />}
        {query.isSuccess && entries.length === 0 && (
          <EmptyState icon={HistoryIcon} title={t("history.empty")} shape="landscape">
            {t("history.emptyBody")}
          </EmptyState>
        )}
        {byDay(entries, new Date(), tr).map((day) => (
          <section key={day.key} aria-label={day.label} className="max-w-[880px]">
            <h2 className="mb-3 text-xl font-bold tracking-tight">{day.label}</h2>
            <ul className="grid grid-cols-1 gap-2">
              {day.entries.map((e) => (
                <Entry key={e.id} entry={e} own={e.person.id === me.userId} />
              ))}
            </ul>
          </section>
        ))}
        {query.isFetchingNextPage && !failure.quiet && (
          <p role="status" className="text-sm text-ink-3">
            {t("history.more")}
          </p>
        )}
        {query.isFetchNextPageError && <Failed onRetry={failure.retry}>{errorText(query.error, tr)}</Failed>}
      </div>
      <div ref={more} aria-hidden="true" />
    </>
  );
}

/** Loads the next page when the end of the list comes near, by scrolling or by moving the focus down. */
function useMore(query: {
  hasNextPage: boolean;
  isFetching: boolean;
  isFetchNextPageError: boolean;
  fetchNextPage: () => Promise<unknown>;
}) {
  const end = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetching, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => {
    const el = end.current;
    // after a failure scrolling does not ask again (useFailure does)
    if (!el || !hasNextPage || isFetching || isFetchNextPageError) return;
    const io = new IntersectionObserver((seen) => seen.some((e) => e.isIntersecting) && void fetchNextPage(), {
      rootMargin: "800px",
    });
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetching, isFetchNextPageError, fetchNextPage]);
  return end;
}

const GAP = "\u0000";

function Entry({ entry: e, own }: { entry: HistoryEntry; own: boolean }) {
  const tr = useT();
  const { t } = tr;
  const { item } = e;
  const episode = item.kind === "Episode";
  const title = episode ? (item.seriesName ?? item.name) : item.name;
  const timed = e.timeKnown && e.at !== null;
  const [before = "", after = ""] = t(
    own ? (timed ? "history.lineYou" : "history.lineYouNoTime") : timed ? "history.line" : "history.lineNoTime",
    { name: e.person.name, title: GAP, time: timed ? formatTime(e.at ?? 0) : "" },
  ).split(GAP);
  const reached =
    e.finished === true
      ? t("history.finished")
      : e.finished === false
        ? e.progress && e.progress >= 0.01
          ? t("history.reached", { percent: formatNumber(e.progress * 100) })
          : t("history.unfinished")
        : null;
  const facts = [timed ? null : t("history.noTime"), reached].filter(Boolean).join(" · ");
  const inner = (
    <>
      <div className="relative aspect-[2/3] w-14 shrink-0 overflow-hidden rounded-md bg-surface-3 ring-1 ring-line-faint">
        <Artwork
          src={sized(item.poster, 120)}
          srcSet={srcSet(item.poster, [120, 240])}
          sizes="56px"
          name={title}
          kind={episode ? "series" : "film"}
        />
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-md leading-snug text-pretty wrap-anywhere text-ink-2">
          {before}
          <strong className="font-semibold text-ink">{title}</strong>
          {after}
        </p>
        <p className="mt-0.5 truncate text-sm text-ink-3">{episode ? episodeLine(item, tr) : item.year}</p>
        {facts && (
          <p className="mt-0.5 flex items-center gap-1.5 text-sm text-ink-3">
            {e.finished && <Check aria-hidden="true" className="size-3.5 shrink-0 text-accent" strokeWidth={2.4} />}
            {facts}
          </p>
        )}
      </div>
    </>
  );
  const look = "flex items-center gap-4 rounded-xl bg-surface-2 p-3 shadow-[inset_0_0_0_1px_var(--lg-line-faint)]";
  return (
    <li>
      {item.id ? (
        <Link to="/item/$id" params={{ id: item.id }} className={cn(look, "hover:bg-surface-3")}>
          {inner}
        </Link>
      ) : (
        <div className={look}>{inner}</div>
      )}
    </li>
  );
}

function Skeleton() {
  const [rows] = useState(() => Array.from({ length: 6 }, (_, i) => `sk-${i}`));
  return (
    <div aria-hidden="true" className="grid max-w-[880px] gap-2">
      {rows.map((k) => (
        <div key={k} className="h-27 animate-pulse rounded-xl bg-surface-2 motion-reduce:animate-none" />
      ))}
    </div>
  );
}
