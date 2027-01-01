import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { configQuery } from "../../lib/api.ts";
import { nextStep } from "../../lib/steps.ts";
import { RunPanel } from "../../ui/run.tsx";

export const Route = createFileRoute("/_app/install")({ component: Install });

function Install() {
  const nav = useNavigate();
  const { data: cfg } = useSuspenseQuery(configQuery);
  const next = nextStep("/install", cfg.config);
  return (
    <RunPanel
      kind="apply"
      label="Install"
      intro="Loge now downloads the services (Docker images, up to about 2 GB in all), starts them and connects them to each other. With a fast internet connection this takes a few minutes, at 10 Mbit/s about half an hour."
      skip={cfg.setupDone ? undefined : {}}
      next={{ label: next === "/sources" ? "Continue to sources" : "Continue", go: () => nav({ to: next }) }}
    />
  );
}
