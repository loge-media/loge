import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { stateQuery } from "../lib/api.ts";
import { desktop } from "../lib/edition.ts";
import { isPage } from "../lib/steps.ts";
import { Gate, Shell } from "../ui/shell.tsx";
import { useSignIn } from "../ui/sign-in.tsx";

/**
 * Where to go after signing in: the panel's page one was sent here from, or a service the panel opens for you (its page
 * sent you here, see src/panel/sso.ts; `leaves`: that one is not part of these pages). Never another site.
 */
function nextOf(search: string): { to: string; leaves: boolean } | undefined {
  const next = new URLSearchParams(search).get("next");
  if (next && isPage(next)) return { to: next, leaves: false };
  return next && /^\/api\/open\/[a-z]+(\?path=[^#]*)?$/.test(next) ? { to: next, leaves: true } : undefined;
}

export const Route = createFileRoute("/login")({
  validateSearch: (q: Record<string, unknown>): { next?: string } =>
    typeof q.next === "string" ? { next: q.next } : {},
  beforeLoad: async ({ context: { queryClient } }) => {
    const s = await queryClient.fetchQuery(stateQuery);
    if (!s.admin) throw redirect({ to: "/setup" });
    const next = nextOf(location.search);
    if (s.user && next?.leaves) location.assign(next.to);
    else if (s.user) throw redirect({ to: next?.to ?? "/" });
  },
  component: desktop ? OpenFromMenu : Login,
});

/** Loge Desktop has no password to ask for: the start menu entry signs the browser in. */
function OpenFromMenu() {
  return (
    <Shell>
      <Gate title="Open Loge from your applications">
        <p>You are signed out here. Start Loge from your applications: it opens this page signed in.</p>
      </Gate>
    </Shell>
  );
}

function Login() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const { submit, form, button } = useSignIn({
    onDone: async () => {
      const next = nextOf(location.search);
      if (next?.leaves) return location.assign(next.to);
      await qc.invalidateQueries();
      await nav({ to: next?.to ?? "/" });
    },
  });
  return (
    <Shell>
      <Gate title="Sign in" onSubmit={submit}>
        {form}
        {button}
      </Gate>
    </Shell>
  );
}
