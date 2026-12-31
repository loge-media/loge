import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Link, Outlet } from "@tanstack/react-router";
import { desktop } from "../lib/edition.ts";
import { useStopped } from "../lib/stopped.ts";
import { Notice } from "../ui/form.tsx";
import { Bare, Gate } from "../ui/shell.tsx";

export interface RouterContext {
  queryClient: QueryClient;
}

/** After "Quit Loge" the page that was open goes, and with it everything that asks Loge again and again. */
function Root() {
  if (!useStopped()) return <Outlet />;
  return (
    <Bare>
      <Gate title="Loge has stopped">
        <p>You can close this page. To watch again, start Loge from your applications.</p>
      </Gate>
    </Bare>
  );
}

export const Route = createRootRouteWithContext<RouterContext>()({
  component: Root,
  notFoundComponent: () => (
    <Bare>
      <Gate title="Nothing here">
        <p>This address is not a page of the panel.</p>
        <Link to="/" className="button primary">
          Back to Loge
        </Link>
      </Gate>
    </Bare>
  ),
  errorComponent: ({ error }) => (
    <Bare>
      <Gate title="Loge does not answer">
        <Notice kind="error">{error instanceof Error ? error.message : String(error)}</Notice>
        <p>
          {desktop
            ? "Loge is not running, or it is just starting. Start it from your applications."
            : "While Loge restarts, for example during an update, the panel is away for about a minute."}
        </p>
        <button type="button" className="primary" onClick={() => location.reload()}>
          Try again
        </button>
      </Gate>
    </Bare>
  ),
});
