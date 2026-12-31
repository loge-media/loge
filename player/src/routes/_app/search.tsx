import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useLocation } from "@tanstack/react-router";
import { type KeyboardEvent, type MouseEvent, useEffect, useRef, useState } from "react";
import type { CatalogTitle, MediaCard, Suggestion } from "../../../../src/player/contracts.ts";
import { rememberPreview, titlePreviewKey } from "../../features/item/preview.ts";
import { CatalogPoster } from "../../features/requests/catalog-card.tsx";
import { RequestButton } from "../../features/requests/request-actions.tsx";
import { rememberSearch } from "../../features/search/history.ts";
import { RecentSearches } from "../../features/search/recent-searches.tsx";
import { SearchField } from "../../features/search/search-field.tsx";
import { MIN_TYPED } from "../../features/search/suggestions.ts";
import { useConfig } from "../../features/shell/config.ts";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { arrowFocus, focusFirst } from "../../lib/arrow-focus.ts";
import { errorText } from "../../lib/errors.ts";
import { isArrow } from "../../lib/next-box.ts";
import { isTouch } from "../../lib/touch.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { useFailure } from "../../lib/use-failure.ts";
import { Failed } from "../../ui/empty-state.tsx";
import { PosterCard, PosterGrid } from "../../ui/media.tsx";
import { PageHeader } from "../../ui/page-header.tsx";

declare module "@tanstack/react-router" {
  interface HistoryState {
    /**
     * What this visit of the search page was about, for the way back to it. Not in the address: a browser lists those
     * for everybody at the device. `user`: another account that comes back here starts empty.
     */
    search?: { user: string; q: string };
  }
}

export const Route = createFileRoute("/_app/search")({
  // from a link or an older bookmark
  validateSearch: (raw: Record<string, unknown>): { q?: string } =>
    typeof raw.q === "string" && raw.q ? { q: raw.q.slice(0, 200) } : {},
  component: SearchPage,
});

/**
 * An empty field shows the last searches, a filled one suggests titles. The search itself asks every service there is, so
 * it runs for a text somebody has settled on, not for every pause in typing: the library first, then (feature
 * `streaming`) the catalogue, then (feature `requests`) what could be requested.
 */
function SearchPage() {
  const tr = useT();
  const { t, tn } = tr;
  useDocumentTitle(t("search.title"));
  const navigate = Route.useNavigate();
  const { me, queryClient } = Route.useRouteContext();
  const user = me.userId;
  const { q: linked } = Route.useSearch();
  const before = useLocation({ select: (l) => l.state.search });
  const { features } = useConfig();
  const [text, setText] = useState(() => linked ?? (before?.user === user ? before.q : ""));
  const [q, setQ] = useState(() => text.trim());
  const input = useRef<HTMLInputElement>(null);
  const below = useRef<HTMLDivElement>(null);
  const enabled = q.length >= MIN_TYPED;
  const result = useQuery({
    queryKey: ["search", user, "results", q],
    queryFn: ({ signal }) => api.search(q, { signal }),
    enabled,
    staleTime: 60_000,
  });
  const requests = useQuery({
    queryKey: ["requests", "search", user, q],
    queryFn: ({ signal }) => api.requestSearch(q, { signal }),
    enabled: enabled && features.includes("requests"),
    staleTime: 60_000,
  });
  const failure = useFailure(q, result, () => result.refetch({ cancelRefetch: false }));
  const requestsFailure = useFailure(q, requests, () => requests.refetch({ cancelRefetch: false }));
  const data = result.data;
  const catalog = features.includes("streaming") ? (data?.catalog ?? []) : [];
  const missing = (requests.data?.results ?? []).filter((r) => !r.libraryId && r.availability !== "available");
  const found = (data?.library.length ?? 0) + catalog.length + missing.length;
  const searching = enabled && result.isPending && failure.error === null;
  const asking =
    searching || (enabled && features.includes("requests") && requests.isPending && requestsFailure.error === null);

  const keep = (typed: string) =>
    navigate({
      search: {},
      state: typed ? { search: { user, q: typed } } : {},
      replace: true,
      resetScroll: false,
    });
  /** The results for this text. `used`: somebody asked for just that, so it is one of their searches from now on. */
  const show = (typed: string, used: boolean) => {
    setText(typed);
    setQ(typed);
    void keep(typed);
    if (used) rememberSearch(queryClient, user, typed);
  };
  const search = (typed: string) => {
    show(typed, true);
    // The keyboard goes, or it covers what was searched for.
    if (isTouch()) below.current?.focus({ preventScroll: true });
    else input.current?.focus();
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: once, for the address the page was opened with
  useEffect(() => {
    if (linked) void keep(linked);
  }, []);

  const pick = async (item: Suggestion) => {
    // A title that can only be asked for has no page: its name is searched for, and the results have the button.
    if (item.request) return search(item.name);
    rememberSearch(queryClient, user, item.name);
    await keep(text.trim());
    if (item.id !== null) {
      rememberPreview(item.id, item);
      void navigate({ to: "/item/$id", params: { id: item.id } });
    } else {
      const kind = item.kind === "Series" ? "series" : "film";
      const tmdb = String(item.tmdbId);
      rememberPreview(titlePreviewKey(kind, tmdb), item);
      void navigate({ to: "/title/$kind/$tmdb", params: { kind, tmdb } });
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!isArrow(e.key) || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    // a dialog's keys come by here, too
    if (!e.currentTarget.contains(document.activeElement)) return;
    if (arrowFocus(e.currentTarget, e.key)) e.preventDefault();
    else if (e.key === "ArrowUp") {
      e.preventDefault();
      input.current?.focus();
      input.current?.scrollIntoView({ block: "center" });
    }
  };
  /** A result opened or asked for: that search was of use. */
  const onUse = (e: MouseEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.target as Node) && (e.target as Element).closest("a, button"))
      rememberSearch(queryClient, user, q);
  };

  return (
    <>
      <PageHeader title={t("search.title")} className="z-2">
        <SearchField
          user={user}
          text={text}
          shown={q}
          outside={features.includes("streaming") || features.includes("requests")}
          inputRef={input}
          onText={(typed) => {
            setText(typed);
            if (!typed.trim()) show("", false);
          }}
          onClosed={() => show(text.trim(), false)}
          onSearch={search}
          onPick={(item) => void pick(item)}
          onDown={() => focusFirst(below.current)}
        />
      </PageHeader>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: only listens; the arrows go between the buttons and links in it */}
      <div
        ref={below}
        tabIndex={-1}
        className="grid grid-cols-1 gap-10 pr-(--lg-gutter-r) pb-12 pl-(--lg-gutter-l) outline-none"
        onKeyDown={onKeyDown}
      >
        {!enabled && (text.trim() ? <p className="text-ink-3">{t("search.hint")}</p> : null)}
        {!text.trim() && <RecentSearches user={user} onSearch={search} onEmpty={() => input.current?.focus()} />}
        <p role="status" className={searching ? "text-ink-3" : "sr-only"}>
          {asking ? t("search.searching") : found > 0 ? tn("search.resultCount", found) : ""}
        </p>
        {enabled && (
          // biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: only listens; the links and buttons in it do the work
          <div className="grid grid-cols-1 gap-10" onClick={onUse}>
            {failure.error !== null && (
              <Failed
                onRetry={() => {
                  failure.retry();
                  if (requestsFailure.error !== null) requestsFailure.retry();
                }}
              >
                {errorText(failure.error, tr)}
              </Failed>
            )}
            {data && !asking && found === 0 && (
              <p role="status" className="wrap-anywhere text-ink-3">
                {t("search.nothing", { q })}
              </p>
            )}
            {data && data.library.length > 0 && <CardSection title={t("search.library")} items={data.library} />}
            {catalog.length > 0 && <CardSection title={t("search.catalog")} items={catalog} preload={false} />}
            {/* one message is enough when nothing answers */}
            {features.includes("requests") && requestsFailure.error !== null && failure.error === null && (
              <Failed onRetry={requestsFailure.retry}>{t("search.requestsFailed")}</Failed>
            )}
            {missing.length > 0 && <RequestSection title={t("search.notInLibrary")} items={missing} />}
          </div>
        )}
      </div>
    </>
  );
}

function CardSection({
  title,
  items,
  preload = "intent",
}: {
  title: string;
  items: MediaCard[];
  preload?: "intent" | false;
}) {
  return (
    <section aria-label={title}>
      <h2 className="mb-3 text-2xl font-bold tracking-tight">{title}</h2>
      <PosterGrid>
        {items.map((item) => (
          <PosterCard key={item.id} item={item} preload={preload} className="w-auto" />
        ))}
      </PosterGrid>
    </section>
  );
}

function RequestSection({ title, items }: { title: string; items: CatalogTitle[] }) {
  return (
    <section aria-label={title}>
      <h2 className="mb-3 text-2xl font-bold tracking-tight">{title}</h2>
      <PosterGrid>
        {items.map((item) => (
          <CatalogPoster key={`${item.mediaType}-${item.tmdbId}`} title={item}>
            <div>
              <RequestButton title={item} />
            </div>
          </CatalogPoster>
        ))}
      </PosterGrid>
    </section>
  );
}
