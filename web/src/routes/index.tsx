// "/" goes to where the user is: setup, login, the next wizard step, or the services page.
import { createFileRoute, redirect } from "@tanstack/react-router";
import { configQuery, stateQuery } from "../lib/api.ts";
import { stepOf, stepsFor } from "../lib/steps.ts";

export const Route = createFileRoute("/")({
  beforeLoad: async ({ context: { queryClient } }) => {
    const s = await queryClient.fetchQuery(stateQuery);
    if (!s.admin) throw redirect({ to: "/setup" });
    if (!s.user) throw redirect({ to: "/login" });
    if (s.setupDone) throw redirect({ to: "/services" });
    const cfg = await queryClient.fetchQuery(configQuery);
    const at = stepOf(cfg.step);
    const step = stepsFor(cfg.config).find((x) => x.to === at)?.to ?? "/start";
    throw redirect({ to: step });
  },
});
