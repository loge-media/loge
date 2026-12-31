// Setup token (from docker logs) → admin account. Only until the admin exists.
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { api, apiToken, call, errText, stateQuery } from "../lib/api.ts";
import { Field, Notice, Spinner, Text } from "../ui/form.tsx";
import { Gate, Shell } from "../ui/shell.tsx";

export const Route = createFileRoute("/setup")({
  beforeLoad: async ({ context: { queryClient } }) => {
    const s = await queryClient.fetchQuery(stateQuery);
    if (s.admin) throw redirect({ to: "/" });
    return { existingAdmin: s.existingAdmin };
  },
  component: Setup,
});

function Setup() {
  const { existingAdmin } = Route.useRouteContext();
  const qc = useQueryClient();
  const nav = useNavigate();
  const [token, setToken] = useState("");
  const [tokenOk, setTokenOk] = useState(false);
  const [user, setUser] = useState(existingAdmin ?? "admin");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const checkToken = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    setBusy(true);
    try {
      await call(api.setup.token.$post({ json: { token } }));
      setTokenOk(true);
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  };
  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr("");
    if (!existingAdmin && pw !== pw2) return setErr("The passwords differ.");
    setBusy(true);
    try {
      apiToken.set((await call(api.setup.admin.$post({ json: { user, password: pw } }))).apiToken);
      await qc.invalidateQueries();
      await nav({ to: "/" });
    } catch (x) {
      setErr(errText(x));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell>
      {!tokenOk ? (
        <Gate title="Welcome to Loge" onSubmit={checkToken}>
          <p>To prove this is your server, enter the setup token. It is in the controller's log:</p>
          <pre className="cmd">docker logs loge</pre>
          <p>If the log shows more than one, take the last: every restart of Loge makes a new one.</p>
          <Field label="Setup token">
            <Text id="token" value={token} onChange={setToken} placeholder="XXXX-XXXX-XXXX" />
          </Field>
          {err ? <Notice kind="error">{err}</Notice> : null}
          <button className="primary" type="submit" disabled={busy}>
            {busy ? <Spinner /> : null} Continue
          </button>
        </Gate>
      ) : (
        <Gate key="admin" title="Admin account" onSubmit={create}>
          {existingAdmin ? (
            <p>
              This server already has a <code>loge.yaml</code>. Sign in with the login its services have (the password
              is in <code>/data/secrets/services.pass</code>, or <code>admin.pass</code> for an install from before
              0.2.2); it becomes your Loge login, and you can change the password under Services afterwards.
            </p>
          ) : (
            <p>
              Your login for this panel. The services Loge sets up (Jellyfin, the download client) get a login of their
              own, which the panel shows you for TV and phone apps; "Open" in the panel signs you in without it.
            </p>
          )}
          <Field label="User name">
            <Text id="user" value={user} onChange={setUser} autoComplete="username" />
          </Field>
          <Field label="Password" hint={existingAdmin ? undefined : "At least 10 characters."}>
            <Text id="password" type="password" value={pw} onChange={setPw} autoComplete="new-password" />
          </Field>
          {existingAdmin ? null : (
            <Field label="Password again">
              <Text id="password2" type="password" value={pw2} onChange={setPw2} autoComplete="new-password" />
            </Field>
          )}
          {err ? <Notice kind="error">{err}</Notice> : null}
          <button className="primary" type="submit" disabled={busy}>
            {busy ? <Spinner /> : null} Create account
          </button>
        </Gate>
      )}
    </Shell>
  );
}
