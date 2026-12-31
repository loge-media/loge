import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Navigate } from "@tanstack/react-router";
import { configQuery } from "../../lib/api.ts";
import { watchesVideo } from "../../lib/steps.ts";
import { RunPanel } from "../../ui/run.tsx";

export const Route = createFileRoute("/_app/apply")({ component: Apply });

function Apply() {
  const { data: cfg } = useSuspenseQuery(configQuery);
  // In the wizard, Sources applies on its own page (a checkpoint "/apply" opens it there); without video there is
  // nothing between Install and the final test.
  if (!cfg.setupDone) return <Navigate to={watchesVideo(cfg.config) ? "/sources" : "/test"} replace />;
  return (
    <RunPanel
      kind="apply"
      label="Apply"
      pending
      intro="Bring the services in line with the saved settings. Safe to run any time: only what changed is touched."
    />
  );
}
