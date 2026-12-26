import { createFileRoute, notFound } from "@tanstack/react-router";
import { HistoryPage } from "../../features/history/history-page.tsx";
import { useT } from "../../i18n/index.ts";
import { useDocumentTitle } from "../../lib/use-document-title.ts";

export const Route = createFileRoute("/_app/history")({
  // a server from before there was one
  beforeLoad: ({ context }) => {
    if (!context.config.history) throw notFound();
  },
  validateSearch: (raw: Record<string, unknown>): { person?: string } =>
    typeof raw.person === "string" && /^[0-9a-f]{32}$/.test(raw.person) ? { person: raw.person } : {},
  component: HistoryRoute,
});

function HistoryRoute() {
  const { t } = useT();
  useDocumentTitle(t("history.title"));
  const navigate = Route.useNavigate();
  const { person } = Route.useSearch();
  const { me } = Route.useRouteContext();
  return (
    <HistoryPage
      me={me}
      // everybody else has only their own, whatever a link says
      person={me.isAdmin ? (person ?? null) : null}
      onPerson={(id) => void navigate({ search: id ? { person: id } : {}, replace: true })}
    />
  );
}
