import { createFileRoute, redirect, useRouter } from "@tanstack/react-router";
import type { Me } from "../../../src/player/contracts.ts";
import { desktop } from "../../../web/src/lib/edition.ts";
import { behindCurtain } from "../features/auth/curtain.ts";
import { DesktopSignIn } from "../features/auth/desktop-sign-in.tsx";
import { LoginPage } from "../features/auth/login-page.tsx";
import { consumeSignedOut, meQueryKey, meQueryOptions, safeRedirect } from "../features/auth/session.ts";
import { homeQuery } from "../features/home/queries.ts";
import { useT } from "../i18n/index.ts";
import { useDocumentTitle } from "../lib/use-document-title.ts";

interface LoginSearch {
  redirect?: string;
  /** ask who is watching, also when someone is signed in ("Watch now" in the panel); their session stays until then */
  who?: true;
}

export const Route = createFileRoute("/login")({
  validateSearch: (search: Record<string, unknown>): LoginSearch => {
    const target = safeRedirect(search.redirect);
    return { ...(target ? { redirect: target } : {}), ...(search.who ? { who: true } : {}) };
  },
  beforeLoad: async ({ context, search }) => {
    if (consumeSignedOut() || search.who) return;
    let signedIn = false;
    try {
      await context.queryClient.fetchQuery(meQueryOptions);
      signedIn = true;
    } catch {
      // Not signed in (or no connection): show the form.
    }
    if (signedIn) throw redirect({ href: search.redirect ?? "/", replace: true });
  },
  component: LoginRoute,
});

function LoginRoute() {
  const { t } = useT();
  useDocumentTitle(t("login.submit"));
  const router = useRouter();
  const { redirect: target } = Route.useSearch();
  const { queryClient } = Route.useRouteContext();

  const onSuccess = (me: Me) => {
    queryClient.setQueryData(meQueryKey, me);
    const go = () => router.navigate({ href: target ?? "/", replace: true });
    void behindCurtain(target ? Promise.resolve() : queryClient.prefetchQuery(homeQuery), go);
  };

  if (desktop) return <DesktopSignIn back={target} />;
  return <LoginPage onSuccess={onSuccess} />;
}
