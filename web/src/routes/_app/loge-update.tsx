// Loge Desktop's updates: a newer version and what it changes, its download, installing it with a restart, how the last one
// ended, the way back, and which versions to look for. The server's updates are another page (updates.tsx).
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { api, call, errText } from "../../lib/api.ts";
import { inWindow } from "../../lib/edition.ts";
import { busy, tellPlayer, type Updates, updatesQuery } from "../../lib/updates.ts";
import { Choice, Notice, Spinner } from "../../ui/form.tsx";
import { PageHead } from "../../ui/page.tsx";

export const Route = createFileRoute("/_app/loge-update")({ component: LogeUpdatePage });

const when = (iso: string) => new Date(iso).toLocaleString();
const day = (iso: string) => new Date(iso).toLocaleDateString();
const mb = (n: number) => `${Math.round(n / 1e6)} MB`;

/** The release's Markdown as headings, points and paragraphs; everything else in it stays the text it is. */
function Changes(p: { text: string }) {
  const blocks: { kind: "h" | "ul" | "p"; lines: string[] }[] = [];
  for (const raw of p.text.split("\n")) {
    const line = raw.trim().replaceAll("**", "").replaceAll("`", "");
    if (!line) {
      blocks.push({ kind: "p", lines: [] });
      continue;
    }
    const kind = /^#+ /.test(line) ? "h" : /^[-*] /.test(line) ? "ul" : "p";
    const text = line.replace(/^(#+|[-*]) /, "");
    const last = blocks.at(-1);
    if (last?.kind === kind && kind !== "h" && last.lines.length) last.lines.push(text);
    else if (last?.kind === "ul" && kind === "p" && /^\s/.test(raw)) last.lines.push(`${last.lines.pop()} ${text}`);
    else blocks.push({ kind, lines: [text] });
  }
  return (
    <div className="changes" id="changes">
      {blocks
        .filter((b) => b.lines.length)
        .map((b, i) => {
          const key = `${i} ${b.lines[0]}`;
          if (b.kind === "h") return <h3 key={key}>{b.lines[0]}</h3>;
          if (b.kind === "p") return <p key={key}>{b.lines.join(" ")}</p>;
          return (
            <ul key={key}>
              {b.lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          );
        })}
    </div>
  );
}

function LastResult(p: { last: NonNullable<Updates["last"]>; onSeen: () => void }) {
  const { kind, from, to, at, result, reason } = p.last;
  const text =
    result === "aborted"
      ? kind === "back"
        ? `Loge did not go back to ${from}: ${reason ?? "it was cut short"}. Nothing was changed.`
        : `The update to Loge ${to} was not installed: ${reason ?? "it was cut short"}. Nothing was changed.`
      : result === "reverted"
        ? `Loge ${to} did not work here (${reason ?? "it did not start"}). Loge ${from} is back, with your settings and data as they were before.`
        : kind === "back"
          ? `Loge ${from} is back, with the settings and data from before the update to ${to}.`
          : `Loge was updated from ${from} to ${to} on ${when(at)}.`;
  return (
    <Notice kind={result === "done" ? "ok" : "warn"}>
      <div className="between" id="last-result">
        <span>{text}</span>
        <button type="button" className="ghost" onClick={p.onSeen}>
          OK
        </button>
      </div>
    </Notice>
  );
}

function LogeUpdatePage() {
  const qc = useQueryClient();
  /** The version that was there when Loge went away to come back as another one. */
  const [leaving, setLeaving] = useState<string>();
  const q = useQuery({ ...updatesQuery, ...(leaving ? { refetchInterval: 1500 } : {}) });
  const u = q.data;
  const away = useRef(false);
  useEffect(() => {
    if (u) tellPlayer(u);
  }, [u]);
  // back again, updated or not: these pages are of the version that was there before
  useEffect(() => {
    if (!leaving) return;
    if (q.error) away.current = true;
    else if (u && (away.current || u.version !== leaving)) window.location.reload();
  }, [leaving, q.error, u]);

  const act = useMutation({
    mutationFn: (f: () => Promise<Updates>) => f(),
    onSuccess: (d) => qc.setQueryData(updatesQuery.queryKey, d),
  });
  const r = api.desktop.updates;
  const go = (f: () => Promise<Updates>) => act.mutate(f);
  /** Shown at once; the answer has the last word. */
  const choose = (s: { channel?: Updates["channel"]; auto?: boolean }) => {
    if (u) qc.setQueryData(updatesQuery.queryKey, { ...u, ...s });
    act.mutate(() => call(r.settings.$post({ json: s })), { onError: () => void q.refetch() });
  };
  const leave = (f: () => Promise<Updates>) => {
    away.current = false;
    act.mutate(f, { onSuccess: () => setLeaving(u?.version) });
  };

  if (!u)
    return (
      <>
        <PageHead title="Updates" />
        {q.error ? <Notice kind="error">{errText(q.error)}</Notice> : <Spinner />}
      </>
    );
  if (leaving)
    return (
      <>
        <PageHead title="Updates" />
        <section className="card" id="leaving">
          <h2>
            <Spinner /> Loge restarts
          </h2>
          <p>
            {inWindow
              ? "This window closes and opens again by itself. It can take a few minutes."
              : "This page comes back by itself. It can take a few minutes; your computer may ask for your password."}
          </p>
        </section>
      </>
    );

  const { offer } = u;
  const possible = !u.cannot && !!offer?.size;
  return (
    <>
      <PageHead title="Updates">
        This is Loge <b>{u.version}</b>
      </PageHead>
      {u.last ? <LastResult last={u.last} onSeen={() => go(() => call(r.seen.$post()))} /> : null}
      {act.error ? <Notice kind="error">{errText(act.error)}</Notice> : null}

      <section className="card">
        {!u.trusted ? (
          <div id="untrusted">
            <h2>This build does not update itself</h2>
            <p>
              It has no key to check a release with, so it looks for none. New versions are on{" "}
              <a href={u.page || "https://github.com/loge-media/loge/releases"} target="_blank" rel="noreferrer">
                Loge's release page
              </a>
              ; installing one over this one keeps your settings and data.
            </p>
          </div>
        ) : offer ? (
          <div id="available">
            <h2>Loge {offer.version} is available</h2>
            <p className="muted">
              {day(offer.created)}
              {offer.channel === "beta" ? ", beta version" : ""}
              {offer.size ? `, ${mb(offer.size)}` : ""} ·{" "}
              <a href={offer.page} target="_blank" rel="noreferrer">
                Release page
              </a>
            </p>
            {offer.changes ? <Changes text={offer.changes} /> : null}
            {u.refused ? (
              <Notice kind="warn">
                This version was tried on this computer and taken back: {u.refused}. It is not downloaded by itself
                again.
              </Notice>
            ) : null}
            {u.problem && !busy(u) ? <Notice kind="warn">Not downloaded: {u.problem}.</Notice> : null}
            {u.unsigned ? (
              <Notice kind="info">
                <span id="unsigned">
                  Loge {u.unsigned} is out too, but without its signature, so this Loge does not take it.
                </span>
              </Notice>
            ) : null}
            {!possible ? (
              <Notice kind="info">
                {u.cannot ?? "This release has no package for this computer."} The package is on the release page;
                installing it over this Loge keeps your settings and data.
              </Notice>
            ) : u.phase === "downloading" ? (
              <div id="download-progress">
                <progress
                  max={u.progress?.total ?? 1}
                  {...(u.progress ? { value: u.progress.done } : {})}
                  aria-label="Download"
                />
                <div className="between">
                  <small className="muted">
                    {u.progress
                      ? `${mb(u.progress.done)} of ${mb(u.progress.total)}. You can go on watching.`
                      : "Loading it"}
                  </small>
                  <button type="button" id="cancel" className="ghost" onClick={() => go(() => call(r.cancel.$post()))}>
                    Cancel
                  </button>
                </div>
              </div>
            ) : u.phase === "ready" || u.phase === "agreed" ? (
              <>
                <p>
                  {u.phase === "agreed"
                    ? "It is installed when you open Loge the next time."
                    : "It is downloaded and its signature is right. Installing it restarts Loge; what is playing stops. Your settings and data stay, and if the new version does not work here, Loge goes back by itself."}
                </p>
                <div className="actions">
                  <button
                    type="button"
                    id="install-now"
                    className="primary"
                    disabled={act.isPending}
                    onClick={() => leave(() => call(r.install.$post({ json: { now: true, window: inWindow } })))}
                  >
                    Restart and install
                  </button>
                  {u.phase === "agreed" ? (
                    <button type="button" id="later" onClick={() => go(() => call(r.later.$post()))}>
                      Not yet
                    </button>
                  ) : (
                    <button
                      type="button"
                      id="install-next"
                      disabled={act.isPending}
                      onClick={() => go(() => call(r.install.$post({ json: { now: false, window: inWindow } })))}
                    >
                      Install at the next start
                    </button>
                  )}
                </div>
              </>
            ) : (
              <div className="actions">
                <button
                  type="button"
                  id="download"
                  className="primary"
                  disabled={busy(u)}
                  onClick={() => go(() => call(r.download.$post()))}
                >
                  {u.refused ? "Download it again" : "Download"}
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            <h2 id="uptodate">{u.checked ? "Loge is up to date." : "Not checked yet."}</h2>
            {u.problem ? <Notice kind="warn">The last check did not work: {u.problem}.</Notice> : null}
            {u.unsigned ? (
              <Notice kind="info">
                <span id="unsigned">
                  Loge {u.unsigned} was published without its signature. This Loge installs only signed versions, so it
                  stays at {u.version}, with nothing to do for you: a signed version is offered here once there is one.
                </span>
              </Notice>
            ) : null}
          </>
        )}
        {u.trusted ? (
          <div className="between checked">
            <small className="muted">{u.checked ? `Last checked ${when(u.checked)}` : ""}</small>
            <button
              type="button"
              id="check"
              disabled={busy(u) || act.isPending}
              onClick={() => go(() => call(r.check.$post()))}
            >
              {u.phase === "checking" || act.isPending ? <Spinner /> : "Check now"}
            </button>
          </div>
        ) : null}
      </section>

      {u.trusted ? (
        <section className="card" id="update-settings">
          <h2 id="channel-title">Which versions</h2>
          <Choice
            name="channel"
            labelledBy="channel-title"
            value={u.channel}
            options={[
              { value: "stable", label: "Finished versions" },
              {
                value: "beta",
                label: "Beta versions, too",
                hint: "New things earlier, for people who like to test. They can have mistakes.",
              },
            ]}
            onChange={(channel) => choose({ channel })}
          />
          <label className="check">
            <input type="checkbox" id="auto" checked={u.auto} onChange={(e) => choose({ auto: e.target.checked })} />
            <span>
              Download new versions in the background
              <small className="muted">Loge always asks before it installs one.</small>
            </span>
          </label>
        </section>
      ) : null}

      {u.back ? (
        <section className="card" id="back-card">
          <h2>Back to Loge {u.back.version}</h2>
          <p>
            Until {day(u.back.until)} Loge keeps the version before the last update, with your settings and data from
            that moment. What you have watched and changed since then is lost when you go back.
          </p>
          <div className="actions">
            <button
              type="button"
              id="back"
              disabled={act.isPending}
              onClick={() =>
                confirm(`Go back to Loge ${u.back?.version}? What you watched and changed since the update is lost.`) &&
                leave(() => call(r.back.$post({ json: { window: inWindow } })))
              }
            >
              Go back to {u.back.version}
            </button>
          </div>
        </section>
      ) : null}
    </>
  );
}
