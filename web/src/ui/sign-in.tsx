// The panel's login: the form of the sign-in page, and the same form on top of a page whose session ended.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { apiToken, errText, stateQuery, TOKEN_HEADER, TOKEN_KEY } from "../lib/api.ts";
import { authClient } from "../lib/auth.ts";
import { desktop } from "../lib/edition.ts";
import { session } from "../lib/session.ts";
import { Field, Notice, Spinner, Text } from "./form.tsx";

/** Fields, button and what happens on submit. `id` goes before the fields' ids, where a page has such fields itself. */
export function useSignIn(p: { id?: string; user?: string; onDone: () => unknown }) {
  const [user, setUser] = useState(p.user ?? "");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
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
    await p.onDone();
  };
  const submit = async (e: FormEvent) => {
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
  const id = p.id ?? "";
  const form = (
    <>
      <Field label="User name">
        <Text id={`${id}user`} value={user} onChange={setUser} autoComplete="username" />
      </Field>
      <Field label="Password">
        <Text id={`${id}password`} type="password" value={pw} onChange={setPw} autoComplete="current-password" />
      </Field>
      {err ? <Notice kind="error">{err}</Notice> : null}
    </>
  );
  const button = (
    <button className="primary" type="submit" disabled={busy}>
      {busy ? <Spinner /> : null} Sign in
    </button>
  );
  return { submit, form, button };
}

/** On every page behind the sign-in: asks for the login when the session has ended, and leaves the page as it is. */
export function SignInAgain() {
  const { over, asks } = useSyncExternalStore(session.subscribe, session.get);
  const qc = useQueryClient();
  const was = useRef(over);
  useEffect(() => {
    // Signed in again: only what failed meanwhile is asked anew. The rest stays, and with it what was typed over it.
    if (was.current && !over) {
      void qc.invalidateQueries({ queryKey: stateQuery.queryKey });
      void qc.refetchQueries({ type: "active", predicate: (q) => q.state.status === "error" });
    }
    was.current = over;
  }, [over, qc]);
  useEffect(() => {
    // signed in again in another tab, or by Loge Desktop's launcher: that session is this page's, too
    const other = (e: StorageEvent) => {
      if (e.key === TOKEN_KEY && e.newValue) session.signedIn();
    };
    window.addEventListener("storage", other);
    return () => window.removeEventListener("storage", other);
  }, []);
  return asks ? <Ask /> : null;
}

function Ask() {
  const { data: s } = useQuery(stateQuery);
  const user = s?.user ?? "";
  const box = useRef<HTMLDialogElement>(null);
  const { submit, form, button } = useSignIn({ id: "again-", user, onDone: () => {} });
  // closed before it is removed: that gives the focus back to where the user was
  useLayoutEffect(() => {
    const d = box.current;
    d?.showModal();
    d?.querySelector<HTMLInputElement>("#again-password")?.focus();
    return () => d?.close();
  }, []);
  const later = (
    <button type="button" id="again-later" onClick={session.later}>
      Not now
    </button>
  );
  return (
    <dialog
      ref={box}
      className="picker"
      id="sign-in-again"
      aria-labelledby="again-title"
      // Escape; the event comes late, so not when the dialog is open again by then
      onClose={() => box.current?.open || session.later()}
    >
      <h3 id="again-title">You are signed out</h3>
      {desktop ? (
        <>
          <p>Start Loge from your applications: it signs this browser in again. Then go on here.</p>
          <div className="actions">{later}</div>
        </>
      ) : (
        <form onSubmit={submit}>
          <p>Your session has ended. Sign in to go on: this page stays as it is.</p>
          {form}
          <div className="actions">
            {later}
            {button}
          </div>
        </form>
      )}
    </dialog>
  );
}
