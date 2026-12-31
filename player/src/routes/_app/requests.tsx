import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, notFound } from "@tanstack/react-router";
import { Inbox, Play, Search, Undo2 } from "lucide-react";
import type { MyRequest, RequestState } from "../../../../src/player/contracts.ts";
import { myRequestsKey } from "../../features/requests/request-actions.tsx";
import { toast } from "../../features/shell/toast-store.ts";
import { useT } from "../../i18n/index.ts";
import { api } from "../../lib/api.ts";
import { cn } from "../../lib/cn.ts";
import { errorText } from "../../lib/errors.ts";
import { formatDate } from "../../lib/format.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";
import { Artwork } from "../../ui/artwork.tsx";
import { EmptyState, Failed } from "../../ui/empty-state.tsx";
import { PageHeader } from "../../ui/page-header.tsx";

export const Route = createFileRoute("/_app/requests")({
  beforeLoad: ({ context }) => {
    if (!context.config.features.includes("requests") || !context.me.requests) throw notFound();
  },
  component: RequestsPage,
});

const STATE_TAG: Record<RequestState, string> = {
  pending: "lg-tag-warn",
  approved: "lg-tag-accent-soft",
  waiting: "lg-tag-warn",
  processing: "lg-tag-accent-soft",
  available: "lg-tag-ok",
  declined: "lg-tag-bad",
  failed: "lg-tag-bad",
};

function RequestsPage() {
  const tr = useT();
  const { t } = tr;
  useDocumentTitle(t("requests.title"));
  const mine = useQuery({
    queryKey: myRequestsKey,
    queryFn: ({ signal }) => api.myRequests({ signal }),
    staleTime: 15_000,
    // Downloads move on by themselves; a minute is soon enough to see "available".
    refetchInterval: 60_000,
  });
  const list = mine.data?.requests ?? [];

  return (
    <>
      <PageHeader title={t("requests.title")} />
      <div data-start data-empty={mine.data && ""} className="pr-(--lg-gutter-r) pb-12 pl-(--lg-gutter-l)">
        {mine.isPending && (
          <p className="text-ink-3" role="status">
            {t("common.loading")}
          </p>
        )}
        {mine.isError && <Failed onRetry={() => void mine.refetch()}>{t("requests.unreachable")}</Failed>}
        {mine.data && list.length === 0 && (
          <EmptyState icon={Inbox} title={t("requests.emptyTitle")} shape="landscape">
            <p>{t("requests.emptyBody")}</p>
            <Link to="/search" className="lg-btn lg-btn-sm lg-btn-primary mt-5">
              <Search aria-hidden="true" />
              {t("nav.search")}
            </Link>
          </EmptyState>
        )}
        {list.length > 0 && (
          <ul className="grid max-w-[860px] grid-cols-1 gap-3">
            {list.map((r) => (
              <RequestRow key={r.id} request={r} />
            ))}
          </ul>
        )}
        {mine.error && list.length > 0 ? <p className="mt-4 text-ink-3">{errorText(mine.error, tr)}</p> : null}
      </div>
    </>
  );
}

function RequestRow({ request: r }: { request: MyRequest }) {
  const tr = useT();
  const { t } = tr;
  const qc = useQueryClient();
  const withdraw = useMutation({
    mutationFn: () => api.cancelRequest(r.id),
    onSuccess: () => {
      toast(t("requests.withdrawn"));
      void qc.invalidateQueries({ queryKey: ["requests"] });
    },
    onError: (err) => toast(errorText(err, tr)),
  });
  const title = r.title;
  const meta = [
    title.year,
    title.mediaType === "tv" ? t("meta.series") : null,
    r.seasons?.length ? t("requests.seasons", { list: r.seasons.join(", ") }) : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <li className="flex items-center gap-4 rounded-2xl bg-surface-2 p-3 shadow-[inset_0_0_0_1px_var(--lg-line-faint)]">
      <div className="relative aspect-[2/3] w-16 shrink-0 overflow-hidden rounded-md bg-surface-3 sm:w-20">
        <Artwork
          src={title.poster ?? undefined}
          name={title.title}
          kind={title.mediaType === "tv" ? "series" : "film"}
        />
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-lg font-semibold">{title.title}</p>
        {meta && <p className="truncate text-sm text-ink-3">{meta}</p>}
        <p className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-ink-3">
          <span className={cn("lg-tag", STATE_TAG[r.state])}>{t(`requests.state.${r.state}`)}</span>
          <span>{t("requests.askedOn", { date: formatDate(r.createdAt) })}</span>
        </p>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-2">
        {r.state === "available" && title.libraryId && (
          <Link to="/item/$id" params={{ id: title.libraryId }} className="lg-btn lg-btn-sm lg-btn-primary">
            <Play aria-hidden="true" className="fill-current" />
            <span className="max-sm:sr-only">{t("requests.open")}</span>
          </Link>
        )}
        {r.canCancel && (
          <button
            type="button"
            className="lg-btn lg-btn-sm lg-btn-glass lg-glass"
            disabled={withdraw.isPending}
            onClick={() => withdraw.mutate()}
          >
            <Undo2 aria-hidden="true" />
            <span className="max-sm:sr-only">
              {withdraw.isPending ? t("requests.withdrawing") : t("requests.withdraw")}
            </span>
          </button>
        )}
      </div>
    </li>
  );
}
