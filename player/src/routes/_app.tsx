import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { markSignedOut, meQueryOptions } from "../features/auth/session.ts";
import { AppShell } from "../features/shell/app-shell.tsx";
import { ErrorScreen } from "../features/shell/error-screen.tsx";
import { Splash } from "../features/shell/splash.tsx";
import { isSessionExpired } from "../lib/api.ts";

/**
 * Everything behind the sign-in. A 401 from `/api/auth/me` sends the user to the sign-in page and back afterwards.
 * A cached `me` keeps navigation instant; once stale (5 min) it is checked again in the background, so a revoked
 * session lands on the sign-in page at its next step. Pointing at a link is no step yet.
 */
export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context, location, preload }) => {
    try {
      const me = await context.queryClient.ensureQueryData({ ...meQueryOptions, revalidateIfStale: !preload });
      return { me };
    } catch (err) {
      if (isSessionExpired(err)) {
        markSignedOut();
        throw redirect({ to: "/login", search: { redirect: location.href }, replace: true });
      }
      throw err;
    }
  },
  component: AppLayout,
  pendingComponent: Splash,
  errorComponent: ({ error }) => <ErrorScreen error={error} />,
});

function AppLayout() {
  const { me: guarded } = Route.useRouteContext();
  // Observing `me` also re-checks the session when the tab regains focus.
  const { data: me = guarded } = useQuery(meQueryOptions);
  return (
    <AppShell me={me}>
      <Outlet />
    </AppShell>
  );
}
