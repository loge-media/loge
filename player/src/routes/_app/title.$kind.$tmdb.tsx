import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, Navigate } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { previewOf, titlePreviewKey } from "../../features/item/preview.ts";
import { PreviewPage } from "../../features/item/preview-page.tsx";
import { titleQuery } from "../../features/item/queries.ts";
import { TitlePicture } from "../../features/item/title-picture.tsx";
import { BackButton } from "../../features/shell/back-button.tsx";
import { useT } from "../../i18n/index.ts";
import { ApiError } from "../../lib/api.ts";
import { errorText } from "../../lib/errors.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { Failed } from "../../ui/empty-state.tsx";

/** A suggested title that is not in the library: Jellyfin is asked for its item, whose page then takes this one's place. */
export const Route = createFileRoute("/_app/title/$kind/$tmdb")({
  loader: ({ context, params, preload: ahead }) =>
    void context.queryClient.prefetchQuery(titleQuery(params.kind, params.tmdb, { ahead })),
  component: TitlePage,
});

function TitlePage() {
  const tr = useT();
  const { t } = tr;
  const { kind, tmdb } = Route.useParams();
  useDocumentTitle(t("action.details"));
  const opened = useQuery(titleQuery(kind, tmdb));

  if (opened.data) return <Navigate to="/item/$id" params={{ id: opened.data.id }} replace />;
  if (opened.isError) {
    const gone = opened.error instanceof ApiError && opened.error.code === "not-found";
    return (
      <div className="relative grid justify-items-start gap-5 pt-[calc(160px+var(--lg-topbar-inset))] pr-(--lg-gutter-r) pl-(--lg-gutter-l) text-ink-3">
        <BackButton />
        {gone ? (
          <p>{t("title.notYet")}</p>
        ) : (
          <Failed onRetry={() => void opened.refetch()}>{errorText(opened.error, tr)}</Failed>
        )}
        <Link to="/search" data-start className="lg-btn lg-btn-glass lg-glass">
          <Search aria-hidden="true" strokeWidth={2} />
          {t("nav.search")}
        </Link>
      </div>
    );
  }
  const preview = previewOf(titlePreviewKey(kind, tmdb));
  return (
    <div className="relative isolate">
      <TitlePicture backdrop={preview?.backdrop ?? null} poster={preview?.poster ?? null} />
      <div data-title-text>
        <BackButton />
        <PreviewPage preview={preview} />
      </div>
    </div>
  );
}
