import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api, call, configQuery } from "../../lib/api.ts";
import { desktop } from "../../lib/edition.ts";
import { useWatch } from "../../lib/watch.ts";
import { RunPanel } from "../../ui/run.tsx";
import { WatchOnTv } from "../../ui/tv.tsx";

export const Route = createFileRoute("/_app/test")({ component: Test });

function Test() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const { data: cfg } = useSuspenseQuery(configQuery);
  // a passing test marks setup as done; keep the wizard's way out while on this page
  const [wizard] = useState(!cfg.setupDone);
  const watch = useWatch();
  const finish = async (play: boolean) => {
    await call(api.finish.$post());
    await qc.invalidateQueries();
    // on this computer straight on to the player; a server's Services page starts with the way to watch (ui/watch.tsx)
    if (desktop && play) watch();
    else await nav({ to: "/services" });
  };
  return (
    <RunPanel
      kind="test"
      label="Final test"
      intro="Every service is checked, a second run must change nothing, and with streaming a public-domain film must play."
      next={wizard ? { label: "Finish", go: () => finish(true) } : undefined}
      without={
        wizard
          ? {
              label: "Finish without streaming",
              note: "Everything else works, only streaming does not play yet. You can finish the setup now, fix streaming on Sources later and run this test again.",
              // on the desktop there is nothing to play then
              go: () => finish(false),
            }
          : undefined
      }
      // Sources applies what changed, and leads back here
      skip={wizard && !desktop ? { apply: () => nav({ to: "/sources" }) } : undefined}
      passed={desktop ? undefined : <WatchOnTv />}
    />
  );
}
