import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { apiToken, errText, stateQuery, TOKEN_HEADER } from "../lib/api.ts";
import { authClient } from "../lib/auth.ts";
import { desktop } from "../lib/edition.ts";
import { Field, Notice, Spinner, Text } from "../ui/form.tsx";
import { Gate, Shell } from "../ui/shell.tsx";

/**
 * Where to go after signing in: a service the panel opens for you (a service's page sent you here, see src/panel/sso.ts).
 * Only the panel's own /api/open/ links, never another site.
 */
function nextUrl(search: string): string | undefined {
  const next = new URLSearchParams(search).get("next");
  return next && /^\/api\/open\/[a-z]+(\?path=[^#]*)?$/.test(next) ? next : undefined;
}

export const Route = createFileRoute("/login")({
  beforeLoad: async ({ context: { queryClient } }) => {
    const s = await queryClient.fetchQuery(stateQuery);
    if (!s.admin) throw redirect({ to: "/setup" });
    const next = nextUrl(location.search);
    if (s.user && next) location.assign(next);
    else if (s.user) throw redirect({ to: "/" });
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
  const [user, setUser] = useState("");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      await signIn();
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  };
  const signIn = async () => {
    const r = await authClient.signIn.username({
      username: user,
      password: pw,
      // the answer carries the API token; without it the session cookie opens nothing in the panel
      fetchOptions: { onSuccess: (ctx) => apiToken.set(ctx.response.headers.get(TOKEN_HEADER)) },
    });
    if (r.error)
      return setErr(
        r.error.status === 429 ? "Too many attempts, wait a few minutes." : (r.error.message ?? "Sign-in failed"),
      );
    const next = nextUrl(location.search);
    if (next) return location.assign(next);
    await qc.invalidateQueries();
    await nav({ to: "/" });
  };
  return (
    <Shell>
      <Gate title="Sign in" onSubmit={submit}>
        <Field label="User name">
          <Text id="user" value={user} onChange={setUser} autoComplete="username" />
        </Field>
        <Field label="Password">
          <Text id="password" type="password" value={pw} onChange={setPw} autoComplete="current-password" />
        </Field>
        {err ? <Notice kind="error">{err}</Notice> : null}
        <button className="primary" type="submit" disabled={busy}>
          {busy ? <Spinner /> : null} Sign in
        </button>
      </Gate>
    </Shell>
  );
}
