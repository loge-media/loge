import { createFileRoute, notFound } from "@tanstack/react-router";
import { LibraryPage } from "../../features/library/library-page.tsx";
import { useT } from "../../i18n/index.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";

export const Route = createFileRoute("/_app/series")({
  // Only with the feature on: the navigation hides it, and an old bookmark gets the 404 page.
  beforeLoad: ({ context }) => {
    if (!context.config.features.includes("series")) throw notFound();
  },
  component: Series,
});

function Series() {
  const { t } = useT();
  useDocumentTitle(t("nav.series"));
  return <LibraryPage kind="series" title={t("nav.series")} />;
}
