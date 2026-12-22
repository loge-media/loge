import type { QueryClient } from "@tanstack/react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Link, Outlet, useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { meQueryKey } from "../features/auth/session.ts";
import { configQueryOptions } from "../features/shell/config.ts";
import { ErrorScreen } from "../features/shell/error-screen.tsx";
import { Screen } from "../features/shell/screen.tsx";
import { SetupScreen } from "../features/shell/setup-screen.tsx";
import { Splash } from "../features/shell/splash.tsx";
import { Toaster } from "../features/shell/toaster.tsx";
import { useLanguage, useT } from "../i18n/index.ts";
import { useDocumentTitle } from "../lib/use-document-title.ts";

export interface RouterContext {
  queryClient: QueryClient;
}

/** `/api/config` needs no session: it says whether the player is set up, its features and the household's language. */
export const Route = createRootRouteWithContext<RouterContext>()({
  beforeLoad: async ({ context }) => {
    const config = await context.queryClient.ensureQueryData(configQueryOptions);
    useLanguage.getState().setHousehold(config.language.ui);
    return { config };
  },
  component: Root,
  pendingComponent: Splash,
  notFoundComponent: NotFound,
  errorComponent: ({ error }) => <ErrorScreen error={error} />,
});

function Root() {
  const { data: config } = useQuery(configQueryOptions);
  const setHousehold = useLanguage((s) => s.setHousehold);
  useEffect(() => {
    if (config) setHousehold(config.language.ui);
  }, [config, setHousehold]);
  // While the setup screen showed, the sign-in guard below it already failed (the server answered "not configured").
  // Once the settings arrive, run every guard again, so the page turns into the sign-in page (or the app) by itself.
  const router = useRouter();
  const qc = useQueryClient();
  const configured = config?.configured;
  const wasConfigured = useRef(configured);
  useEffect(() => {
    const was = wasConfigured.current;
    wasConfigured.current = configured;
    if (was === false && configured === true) {
      qc.removeQueries({ queryKey: meQueryKey });
      void router.invalidate();
    }
  }, [configured, qc, router]);
  return (
    <>
      {config && !config.configured ? <SetupScreen /> : <Outlet />}
      <Toaster />
    </>
  );
}

function NotFound() {
  const { t } = useT();
  useDocumentTitle(t("notFound.title"));
  return (
    <Screen
      eyebrow="404"
      title={t("notFound.title")}
      actions={
        <Link to="/" className="lg-btn lg-btn-primary">
          {t("common.toStart")}
        </Link>
      }
    >
      {t("notFound.body")}
    </Screen>
  );
}
