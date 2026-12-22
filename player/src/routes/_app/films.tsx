import { createFileRoute, notFound } from "@tanstack/react-router";
import { LibraryPage } from "../../features/library/library-page.tsx";
import { useT } from "../../i18n/index.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";

export const Route = createFileRoute("/_app/films")({
  // Only with the feature on: the navigation hides it, and an old bookmark gets the 404 page.
  beforeLoad: ({ context }) => {
    if (!context.config.features.includes("films")) throw notFound();
  },
  component: Films,
});

function Films() {
  const { t } = useT();
  useDocumentTitle(t("nav.films"));
  return <LibraryPage kind="films" title={t("nav.films")} />;
}
