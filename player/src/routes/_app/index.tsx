import { createFileRoute } from "@tanstack/react-router";
import { StartPage } from "../../features/home/start-page.tsx";
import { useDocumentTitle } from "../../lib/use-document-title.ts";

export const Route = createFileRoute("/_app/")({
  component: Start,
});

function Start() {
  useDocumentTitle();
  const { me } = Route.useRouteContext();
  return <StartPage me={me} />;
}
