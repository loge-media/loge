import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useState } from "react";
import type { CatalogTitle, MediaCard } from "../../../../src/player/contracts.ts";
import { CatalogPoster } from "../../features/requests/catalog-card.tsx";
import { RequestButton } from "../../features/requests/request-actions.tsx";
import { useConfig } from "../../features/shell/config.ts";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { errorText } from "../../lib/errors.ts";
import { useDebounced } from "../../lib/use-debounced.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { PosterCard, PosterGrid } from "../../ui/media.tsx";
import { PageHeader } from "../../ui/page-header.tsx";

export const Route = createFileRoute("/_app/search")({
  validateSearch: (raw: Record<string, unknown>): { q?: string } =>
    typeof raw.q === "string" && raw.q ? { q: raw.q.slice(0, 200) } : {},
  component: SearchPage,
});

/** The library first, then (feature `streaming`) the catalogue, then (feature `requests`) what could be requested. */
function SearchPage() {
  const tr = useT();
  const { t } = tr;
  useDocumentTitle(t("search.title"));
  const navigate = Route.useNavigate();
  const { q: initial = "" } = Route.useSearch();
  const { features } = useConfig();
  const [text, setText] = useState(initial);
  const q = useDebounced(text.trim(), 300);
  const enabled = q.length >= 2;
  const result = useQuery({
    queryKey: ["search", q],
    queryFn: ({ signal }) => api.search(q, { signal }),
    enabled,
    staleTime: 60_000,
  });
  const requests = useQuery({
    queryKey: ["requests", "search", q],
    queryFn: ({ signal }) => api.requestSearch(q, { signal }),
    enabled: enabled && features.includes("requests"),
    staleTime: 60_000,
  });
  const data = result.data;
  const catalog = features.includes("streaming") ? (data?.catalog ?? []) : [];
  const missing = (requests.data?.results ?? []).filter((r) => !r.libraryId && r.availability !== "available");
  const nothing =
    data && data.library.length === 0 && catalog.length === 0 && missing.length === 0 && !requests.isPending;

  return (
    <>
      <PageHeader title={t("search.title")}>
        <label className="lg-glass mt-5 flex h-13 max-w-[640px] items-center gap-3 rounded-pill px-5 text-ink-3">
          <Search aria-hidden="true" className="size-5 shrink-0" strokeWidth={1.8} />
          <span className="sr-only">{t("search.label")}</span>
          <input
            type="search"
            // biome-ignore lint/a11y/noAutofocus: the search page exists to type into
            autoFocus
            value={text}
            maxLength={200}
            onChange={(e) => {
              setText(e.target.value);
              void navigate({ search: e.target.value ? { q: e.target.value } : {}, replace: true });
            }}
            placeholder={t("search.placeholder")}
            className="min-w-0 flex-1 bg-transparent text-[1rem] text-ink outline-none placeholder:text-ink-3"
          />
        </label>
      </PageHeader>
      <div className="grid gap-10 pr-(--lg-gutter-r) pb-12 pl-(--lg-gutter-l)" aria-live="polite">
        {!enabled && <p className="text-ink-3">{t("search.hint")}</p>}
        {enabled && result.isPending && (
          <p className="text-ink-3" role="status">
            {t("search.searching")}
          </p>
        )}
        {result.isError && <p className="text-ink-3">{errorText(result.error, tr)}</p>}
        {nothing && <p className="text-ink-3">{t("search.nothing", { q })}</p>}
        {data && data.library.length > 0 && <CardSection title={t("search.library")} items={data.library} />}
        {catalog.length > 0 && <CardSection title={t("search.catalog")} items={catalog} preload={false} />}
        {features.includes("requests") && requests.isError && (
          <p className="text-ink-3">{t("search.requestsFailed")}</p>
        )}
        {missing.length > 0 && <RequestSection title={t("search.notInLibrary")} items={missing} />}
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
