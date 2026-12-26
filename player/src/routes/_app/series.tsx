import { createFileRoute, notFound } from "@tanstack/react-router";
import { LibraryPage } from "../../features/library/library-page.tsx";
import { type LibrarySearch, librarySearch } from "../../features/library/queries.ts";
import { useT } from "../../i18n/index.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";

export const Route = createFileRoute("/_app/series")({
  validateSearch: (search: Record<string, unknown>): LibrarySearch => librarySearch(search),
  // Only with the feature on: the navigation hides it, and an old bookmark gets the 404 page.
  beforeLoad: ({ context }) => {
    if (!context.config.features.includes("series")) throw notFound();
  },
  component: Series,
});

function Series() {
  const { t } = useT();
  useDocumentTitle(t("nav.series"));
  const { me } = Route.useRouteContext();
  const { sort } = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <LibraryPage
      userId={me.userId}
      kind="series"
      title={t("nav.series")}
      sort={sort}
      onSort={(next) => void navigate({ search: librarySearch({ sort: next }), replace: true, resetScroll: false })}
    />
  );
}
