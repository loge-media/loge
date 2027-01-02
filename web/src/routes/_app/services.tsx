// Services: status, logs and restart of every Loge-managed container, and the plugins' periodic jobs.
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Fragment, useEffect, useRef, useState } from "react";
import { serviceName } from "../../../../src/plugins/meta.ts";
import { api, apiToken, call, errText, NO_SESSION, SIGNED_OUT, TOKEN_HEADER } from "../../lib/api.ts";
import { authClient } from "../../lib/auth.ts";
import { desktop, inWindow } from "../../lib/edition.ts";
import { fileTime, saveText } from "../../lib/save.ts";
import { session } from "../../lib/session.ts";
import { logeStopped } from "../../lib/stopped.ts";
import { Field, Notice, Spinner, Text } from "../../ui/form.tsx";
import { PageHead } from "../../ui/page.tsx";
import { WatchOnTv } from "../../ui/tv.tsx";
import { useWatchAt, Watch } from "../../ui/watch.tsx";

export const Route = createFileRoute("/_app/services")({ component: ServicesPage });

function Logs(p: { id: string; onClose: () => void }) {
  const [tail, setTail] = useState(300);
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLPreElement>(null);
  const logs = useQuery({
    queryKey: ["logs", p.id, tail],
    queryFn: () => call(api.services[":id"].logs.$get({ param: { id: p.id }, query: { tail: String(tail) } })),
    refetchInterval: follow ? 3000 : false,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll down whenever new text arrives
  useEffect(() => {
    if (box.current && follow) box.current.scrollTop = box.current.scrollHeight;
  }, [logs.data, follow]);
  const text = logs.data?.logs ?? "";
  const [copied, setCopied] = useState(false);
  return (
    <div className="logs">
      <div className="row">
        <b>Log of {serviceName(p.id)}</b>
        <span className="grow" />
        <label className="check">
          <input type="checkbox" checked={follow} onChange={() => setFollow(!follow)} /> follow
        </label>
        <select aria-label="How many lines" value={tail} onChange={(e) => setTail(Number(e.target.value))}>
          {[100, 300, 1000, 5000].map((n) => (
            <option key={n} value={n}>
              last {n}
            </option>
          ))}
        </select>
        <button type="button" onClick={p.onClose}>
          Close
        </button>
      </div>
      <pre ref={box} id="logtext">
        {logs.error ? errText(logs.error) : text}
      </pre>
      <div className="row">
        <small className="muted grow">Keys, passwords and links to files are replaced by ***.</small>
        {/* only a page opened over https (or on this computer) may write to the clipboard */}
        {navigator.clipboard ? (
          <button
            type="button"
            id="log-copy"
            disabled={!text}
            onClick={() => navigator.clipboard.writeText(text).then(() => setCopied(true))}
          >
            {copied ? "Copied" : "Copy"}
          </button>
        ) : null}
        <button
          type="button"
          id="log-download"
          disabled={!text}
          onClick={() => saveText(`loge-${p.id}-${fileTime(new Date())}.log`, text)}
        >
          Download
        </button>
      </div>
    </div>
  );
}

function Jobs() {
  const jobs = useQuery({ queryKey: ["jobs"], queryFn: () => call(api.jobs.$get()), refetchInterval: 15000 });
  const run = useMutation({
    mutationFn: (id: string) => call(api.jobs[":id"].run.$post({ param: { id } })),
    onSettled: () => jobs.refetch(),
  });
  if (!jobs.data?.length) return null;
  return (
    <>
      <h2>Jobs</h2>
      {run.error ? <Notice kind="error">{errText(run.error)}</Notice> : null}
      <div className="rows" id="jobs">
        {jobs.data.map((j) => {
          const l = j.last;
          const dot = !l ? "" : l.status === "failed" ? "bad" : l.status === "skipped" ? "warn" : "ok";
          const busy = run.isPending && run.variables === j.id;
          return (
            <div className="svc job" key={j.id} id={`job-${j.id}`}>
              <div className="name">
                <b>{j.title}</b>
                <small>every {j.everyMinutes % 60 ? `${j.everyMinutes} min` : `${j.everyMinutes / 60} h`}</small>
              </div>
              <div className="state">
                <span>
                  <span className={`dot ${dot}`} />
                  {l ? `${l.status}, ${new Date(l.at).toLocaleString()}` : "not run yet"}
                </span>
                {l?.detail ? <small>{l.detail}</small> : null}
                {l?.status === "failed" && j.next ? <small className="next-try">{nextTry(j.next)}</small> : null}
              </div>
              <div className="acts">
                <button type="button" className="run-btn" onClick={() => run.mutate(j.id)} disabled={busy}>
                  {busy ? <Spinner /> : "Run now"}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

/**
 * The login Loge gave the services, for TV and phone apps and the services' own pages, and the panel's own password.
 * Two different things since 0.2.2: a service never sees the panel's password. Loge's own player takes both logins and
 * asks the panel about this one (src/panel/sso.ts).
 */
function Logins() {
  const login = useQuery({ queryKey: ["apps-login"], queryFn: () => call(api["apps-login"].$get()) });
  const [shown, setShown] = useState(false);
  const [copied, setCopied] = useState(false);
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [msg, setMsg] = useState<{ kind: "ok" | "warn" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const l = login.data;
  const PLAYER_SAYS: Record<string, string> = {
    "signed-out":
      "So is the player, where you used this login. The first change also ends older sign-ins there with the login for apps.",
    waiting: "The player did not answer. Loge keeps trying: until then it stays open where you used the old password.",
  };
  const change = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    if (next !== again) return setMsg({ kind: "error", text: "The new passwords differ." });
    if (next.length < 10) return setMsg({ kind: "error", text: "At least 10 characters." });
    setBusy(true);
    let player = "";
    const ended = session.watch(false);
    const r = await authClient.changePassword({
      currentPassword: cur,
      newPassword: next,
      revokeOtherSessions: true,
      fetchOptions: {
        headers: { [TOKEN_HEADER]: apiToken.get() },
        // the other sessions end and this one is new: it comes with a new API token
        onSuccess: (ctx) => {
          const t = ctx.response.headers.get(TOKEN_HEADER);
          if (t) apiToken.set(t);
          player = ctx.response.headers.get("x-loge-player") ?? "";
        },
      },
    });
    setBusy(false);
    if (r.error?.message === NO_SESSION) {
      ended();
      return setMsg({ kind: "error", text: SIGNED_OUT });
    }
    if (r.error) return setMsg({ kind: "error", text: r.error.message ?? "The password was not changed." });
    setCur("");
    setNext("");
    setAgain("");
    setMsg({
      kind: player === "waiting" ? "warn" : "ok",
      text: ["Password changed. Other browsers are signed out of the panel.", PLAYER_SAYS[player]]
        .filter(Boolean)
        .join(" "),
    });
  };
  return (
    <>
      <h2>Logins</h2>
      <div id="apps-login" className="panel">
        <p>
          <b>Login for apps</b>:{" "}
          {desktop
            ? 'for a Jellyfin app on this computer. Loge made it up; "Watch" and "Open" above sign you in without it.'
            : `Jellyfin on TVs and phones, Seerr, Audiobookshelf, and the download client's own page. Loge made it up; it is not your Loge password, and "Open" above signs you in without it. Loge's own player takes your Loge login.`}
        </p>
        <p className="muted" id="apps-login-admin">
          This login is the administrator of Jellyfin and the other services: whoever has it can change and delete
          everything there. Use it on your own devices.{" "}
          {desktop
            ? "For children, guests and relatives add users of their own in Jellyfin (Open → Dashboard → Users)."
            : "For everyone else in the house add a profile under Settings → Profiles."}
        </p>
        {login.error ? <Notice kind="error">{errText(login.error)}</Notice> : null}
        {l?.pending ? (
          <Notice kind="warn">
            This install is from before 0.2.2, where the services had your Loge password. Run Apply once: the services
            get a login of their own, which is shown here afterwards. Apps that are signed in stay signed in.
          </Notice>
        ) : l?.user && l.password ? (
          <p className="row">
            <span>
              User <code id="apps-user">{l.user}</code>, password{" "}
              <code id="apps-password">{shown ? l.password : "•".repeat(12)}</code>
            </span>
            <button type="button" id="apps-show" onClick={() => setShown(!shown)}>
              {shown ? "Hide" : "Show"}
            </button>
            <button
              type="button"
              onClick={() =>
                navigator.clipboard?.writeText(l.password ?? "").then(
                  () => setCopied(true),
                  () => setShown(true),
                )
              }
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </p>
        ) : null}
        {desktop ? null : (
          <details id="panel-password" className="advanced">
            <summary>Change your Loge password</summary>
            <form onSubmit={change}>
              <Field label="Current password">
                <Text id="pw-current" type="password" value={cur} onChange={setCur} autoComplete="current-password" />
              </Field>
              <Field label="New password" hint="At least 10 characters. Use it nowhere else.">
                <Text id="pw-new" type="password" value={next} onChange={setNext} autoComplete="new-password" />
              </Field>
              <Field label="New password again">
                <Text id="pw-again" type="password" value={again} onChange={setAgain} autoComplete="new-password" />
              </Field>
              {msg ? <Notice kind={msg.kind}>{msg.text}</Notice> : null}
              <button type="submit" id="pw-change" disabled={busy || !cur || !next}>
                Change password
              </button>
            </form>
          </details>
        )}
      </div>
    </>
  );
}

/** A time today is enough as a time; a job that is due runs within a minute. */
function nextTry(next: string): string {
  const at = new Date(next);
  if (at.getTime() <= Date.now()) return "next try in a moment";
  const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return `next try ${at.toDateString() === new Date().toDateString() ? time : `${at.toLocaleDateString()}, ${time}`}`;
}

/** Loge Desktop in a browser: the way to end Loge, which closing the browser leaves running. In its own window that ends it. */
function Quit() {
  const quit = useMutation({ mutationFn: () => call(api.desktop.quit.$post()), onSuccess: logeStopped });
  return (
    <>
      <section className="card between" id="desktop-bar">
        <span>
          <b>Loge runs on this computer</b>
          <br />
          <small className="muted">It keeps running when you close the browser.</small>
        </span>
        <button
          type="button"
          id="quit"
          className="ghost"
          disabled={quit.isPending}
          onClick={() => confirm("Stop Loge? What is playing stops, too.") && quit.mutate()}
        >
          {quit.isPending ? <Spinner /> : null} Quit Loge
        </button>
      </section>
      {quit.error ? <Notice kind="error">{errText(quit.error)}</Notice> : null}
    </>
  );
}

/**
 * Services that are not there because the saved settings wait for an Apply: after a restored backup all of them, or the ones
 * of an extra that was just switched on. Without this the page shows red rows and no way on.
 */
function NotApplied({ missing }: { missing: number }) {
  const run = useQuery({ queryKey: ["run"], queryFn: () => call(api.run.$get()), enabled: missing > 0, staleTime: 0 });
  if (!missing || !run.data?.pending || run.data.running) return null;
  return (
    <Notice kind="warn">
      <p id="not-applied">
        Your saved settings are not applied yet, for example after a restored backup.{" "}
        {missing === 1 ? "One service is" : `${missing} services are`} still missing. Apply installs what is missing.
      </p>
      <Link to="/apply" className="button primary" id="to-apply">
        Go to Apply
      </Link>
    </Notice>
  );
}

function ServicesPage() {
  const watch = useWatchAt();
  const list = useQuery({ queryKey: ["services"], queryFn: () => call(api.services.$get()), refetchInterval: 5000 });
  const [logs, setLogs] = useState<string | null>(null);
  const restart = useMutation({
    mutationFn: (id: string) => call(api.services[":id"].restart.$post({ param: { id } })),
    onSettled: () => list.refetch(),
  });
  const wanted = list.data?.filter((s) => s.wanted) ?? [];
  const up = wanted.filter((s) => s.state === "running" && s.healthy !== false && !s.portTaken);
  const down = wanted.filter((s) => !up.includes(s));
  const off = (list.data?.length ?? 0) - wanted.length;
  return (
    <>
      <PageHead title="Services">
        {!list.data
          ? "Everything Loge runs for you."
          : down.length === 0
            ? "Everything Loge runs for you. All of it is up."
            : `Everything Loge runs for you. ${down.length === 1 ? "One service needs" : `${down.length} services need`} a look.`}
      </PageHead>
      {desktop ? null : <NotApplied missing={wanted.filter((s) => s.state === "missing").length} />}
      {desktop ? null : <Watch />}
      {desktop && !inWindow ? <Quit /> : null}
      {list.error ? <Notice kind="error">{errText(list.error)}</Notice> : null}
      {restart.error ? <Notice kind="error">{errText(restart.error)}</Notice> : null}
      {!list.data && !list.error ? (
        <p>
          <Spinner />
        </p>
      ) : null}
      {list.data ? (
        <div className="stats" id="svc-stats">
          <div className="stat">
            <b>
              <span className="dot ok" />
              {up.length} running
            </b>
            <small>
              of {wanted.length} services{off ? `, ${off} switched off` : ""}
            </small>
          </div>
          {down.length ? (
            <div className="stat">
              <b>
                <span className={`dot ${down.some((s) => s.state !== "running") ? "bad" : "warn"}`} />
                {down.length} not well
              </b>
              <small>{down.map((s) => serviceName(s.id)).join(", ")}</small>
            </div>
          ) : null}
        </div>
      ) : null}
      {list.data ? (
        <div className="rows services">
          {list.data.map((s) => {
            const dot = !s.wanted
              ? ""
              : s.state !== "running"
                ? "bad"
                : s.healthy === false || s.portTaken
                  ? "warn"
                  : "ok";
            const busy = restart.isPending && restart.variables === s.id;
            // the player's button goes where the card above does, and is not there when only the user knows the address
            const player = s.id === "player" && watch?.app === "player" ? watch : undefined;
            return (
              <Fragment key={s.id}>
                <div className={`svc${dot === "warn" || dot === "bad" ? " unwell" : ""}`} id={`svc-${s.id}`}>
                  <span className="glyph">{s.id.slice(0, 1)}</span>
                  <div className="name">
                    <b>{serviceName(s.id)}</b>
                    <small>
                      {s.adopted ? "your own container, adopted · " : ""}
                      {s.wanted ? "" : "switched off, data kept · "}
                      {s.link?.hint && s.state === "running" ? `${s.link.hint} · ` : ""}
                      <span className="mono">{s.image.split("/").pop()}</span>
                    </small>
                  </div>
                  <div className="state">
                    <span>
                      <span className={`dot ${dot}`} title={s.healthy === false ? "not answering" : s.state} />
                      {s.state}
                      {s.healthy === false ? " · not answering" : ""}
                      {s.portTaken ? ` · port ${s.port} is taken` : ""}
                    </span>
                    <small>{s.status}</small>
                  </div>
                  <div className="acts">
                    {s.port && s.link && s.state === "running" && (!player || player.open) ? (
                      <a
                        className="button"
                        href={
                          player?.open ??
                          // behind Loge's Caddy the panel signs you in on the way, and picks the address: the LAN port,
                          // the service's own host with a domain, or its tailnet address on the tailnet name
                          (s.open
                            ? `${s.open}${s.link.path ? `?path=${encodeURIComponent(s.link.path)}` : ""}`
                            : // on the tailnet name, the service's tailnet URL (it has its own port there)
                              s.tailnet && new URL(s.tailnet).hostname === location.hostname
                              ? `${s.tailnet}${s.link.path ?? ""}`
                              : // plain HTTP on the service's port; on the tailnet name too (only Serve's ports have HTTPS)
                                `http://${location.hostname}:${s.port}${s.link.path ?? ""}`)
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Open
                      </a>
                    ) : null}
                    {s.adopted ? null : (
                      <>
                        <button
                          type="button"
                          className="ghost logs-btn"
                          aria-expanded={logs === s.id}
                          onClick={() => setLogs(logs === s.id ? null : s.id)}
                          disabled={s.state === "missing"}
                        >
                          Logs
                        </button>
                        <button
                          type="button"
                          className="ghost restart-btn"
                          onClick={() => confirm(`Restart ${serviceName(s.id)}?`) && restart.mutate(s.id)}
                          disabled={busy || s.state === "missing"}
                        >
                          {busy ? <Spinner /> : "Restart"}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                {logs === s.id ? <Logs id={s.id} onClose={() => setLogs(null)} /> : null}
              </Fragment>
            );
          })}
        </div>
      ) : null}
      {desktop ? null : <WatchOnTv />}
      <Logins />
      <Jobs />
    </>
  );
}
