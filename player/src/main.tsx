// Must run before the contracts build their schemas (see zod-csp.ts).
import "./lib/zod-csp.ts";
import "./styles.css";
import { CSPProvider } from "@base-ui/react/csp-provider";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { panelUrl } from "../../web/src/lib/edition.ts";
import { installWindowBar, installWindowKeys } from "../../web/src/lib/window-bar.ts";
import { installGlobalErrorLogging, setRouteResolver } from "./lib/client-log.ts";
import { createApp } from "./router.ts";

const { queryClient, router } = createApp();
setRouteResolver(() => router.state.matches.at(-1)?.fullPath);
installGlobalErrorLogging();
installWindowBar();
installWindowKeys({
  watch: () => void router.navigate({ to: "/" }),
  settings: () => panelUrl && window.location.assign(panelUrl),
});

const root = document.getElementById("root");
if (!root) throw new Error("#root missing");

createRoot(root).render(
  <StrictMode>
    <CSPProvider disableStyleElements>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </CSPProvider>
  </StrictMode>,
);
