// Updates: newer Loge releases and what they change, the update itself (Loge restarts, the services follow), rollback,
// and a backup of the settings to download.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { api, call, errText, type RunSummary } from "../../lib/api.ts";
import { docs } from "../../lib/docs.ts";
import { Field, Notice, Spinner, Text } from "../../ui/form.tsx";
import { PageHead } from "../../ui/page.tsx";
import { Results, RunLog } from "../../ui/run.tsx";

export const Route = createFileRoute("/_app/updates")({ component: UpdatesPage });

const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : "");

/** `loge export` as a download; the server asks for the password again, the file holds every secret. */
async function downloadBackup(password: string): Promise<string[]> {
  const res = await api.backup.$post({ json: { password } });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg;
    } catch {}
    throw new Error(msg);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "loge-backup.json.gz";
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  let notes: { outside?: string[]; skipped?: string[] } = {};
  try {
    notes = JSON.parse(decodeURIComponent(res.headers.get("x-loge-backup-notes") ?? "{}"));
  } catch {}
  return [
    ...(notes.outside ?? []).map((p) => `${p} is outside /data/secrets and not in the file.`),
    ...(notes.skipped ?? []).map((p) => `${p} was left out.`),
  ];
}

function BackupCard() {
  const [password, setPassword] = useState("");
  const save = useMutation({ mutationFn: downloadBackup, onSuccess: () => setPassword("") });
  return (
    <section className="card" id="backup">
      <h2>Backup</h2>
      <p>
        One file with the settings of this install: <code>loge.yaml</code>, the secrets, the panel accounts. Restore it
        with <code>loge import</code> (
        <a href={docs("backup.md")} target="_blank" rel="noreferrer">
          how that works
        </a>
        ). The services' own data and your media are not in it.
      </p>
      <Notice kind="warn">
        The file holds every secret of the install (the services' password, API keys, the debrid key). Keep it as safe
        as a password.
      </Notice>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (password) save.mutate(password);
        }}
      >
        <Field label="Your Loge password">
          <Text
            id="backup-password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={setPassword}
          />
        </Field>
        {save.error ? <Notice kind="error">{errText(save.error)}</Notice> : null}
        {save.data ? (
          <Notice kind={save.data.length ? "warn" : "ok"}>
            Backup downloaded.{save.data.length ? ` ${save.data.join(" ")}` : ""}
          </Notice>
        ) : null}
        <div className="actions">
          <button type="submit" id="backup-download" disabled={!password || save.isPending}>
            {save.isPending ? <Spinner /> : "Download backup"}
          </button>
        </div>
      </form>
    </section>
  );
}

const FileName = (p: { name: string }) => (
  <>
    {" "}
    (<code>{p.name}</code>)
  </>
);

/** Compose made Loge's container, so the new version belongs in its file: Loge says how and does not swap it. */
function ByCompose(p: {
  compose: { project: string; service: string; files?: string; swapped: boolean };
  image: string;
}) {
  const { project, service, files, swapped } = p.compose;
  return (
    <div id="by-compose">
      <p>
        Loge runs under Compose (project {project}, service {service}), so the update is made there:
      </p>
      <ol className="howto">
        <li>
          Download the backup below. It holds the settings only; Loge copies the data of the services by itself before
          they get their new versions.
        </li>
        <li>
          In your Compose file{files ? <FileName name={files} /> : null}, set the image of the service:{" "}
          <code>{p.image}</code>
        </li>
        <li>
          Run <code>docker compose up -d {service}</code> in the folder and with the options you started it with. With
          Portainer or a NAS's container app, edit the project and start it again there.
        </li>
        <li>The services follow by themselves when the new Loge starts. This page shows how that goes.</li>
      </ol>
      <p className="muted">"Roll back" is not possible for an update like this.</p>
      {swapped ? (
        <p id="compose-swapped">
          Until then, leave the project as it is: Loge got its present version without Compose, so the file may still
          name an older one. That one would start on data the newer one has used already.
        </p>
      ) : null}
    </div>
  );
}

/** The tag of an image name: "latest" when it names none, nothing when it is pinned by digest only. */
function tagOf(image: string): string | undefined {
  const [name = "", digest] = image.split("@");
  return /:([^:/]+)$/.exec(name)?.[1] ?? (digest ? undefined : "latest");
}

/** The tags CI moves to each newer build (docs/release.md, "Image tags"). */
const MOVING = ["latest", "edge"];
const isRelease = (image: string) => /^\d+\.\d+\.\d+$/.test(tagOf(image) ?? "");

/**
 * The server offers finished releases only (src/releases.ts). A Loge that is none of them has newer builds or test
 * versions which the check does not see: say so, and how to get one.
 */
function ByHand(p: { current: string; image: string; compose: { service: string; files?: string } | null }) {
  const { current, image, compose } = p;
  const tag = tagOf(image);
  const moving = !!tag && MOVING.includes(tag);
  const test = !moving && current.includes("-");
  return (
    <div id="by-hand">
      <p>Loge looks only for finished releases, with a number like 1.2.3. None is newer than this Loge {current}.</p>
      {moving ? (
        <p>
          It runs from the image tag <code>{tag}</code>. A newer build under the same tag is not shown here. To get one:
        </p>
      ) : test ? (
        <p>
          It is a test version. A newer test version is not shown here, only the finished release once it is out. To get
          a newer test version (
          <a href="https://github.com/loge-media/loge/releases" target="_blank" rel="noreferrer">
            all versions
          </a>
          ):
        </p>
      ) : (
        <p>
          Its image has no version number in the name, so it may be a build between two releases. Newer builds are not
          shown here. To get one:
        </p>
      )}
      <ol className="howto">
        <li>Download the backup below.</li>
        {compose ? (
          <li>
            {moving ? (
              <>
                Run <code>docker compose pull {compose.service}</code>, then{" "}
              </>
            ) : (
              <>
                In your Compose file{compose.files ? <FileName name={compose.files} /> : null}, set the image of the
                service {compose.service} to the newer version. Then run{" "}
              </>
            )}
            <code>docker compose up -d {compose.service}</code>, in the folder and with the options you started it with.
            With Portainer or a NAS's container app, do the same there.
          </li>
        ) : (
          <li>
            {moving ? (
              <>
                Run <code>docker pull {image}</code>, then make
              </>
            ) : (
              "Make"
            )}{" "}
            the container anew{moving ? "" : " with the newer image"} (
            <a href={docs("updates.md#updating-by-hand")} target="_blank" rel="noreferrer">
              how that works
            </a>
            ).
          </li>
        )}
        <li>
          Open <Link to="/apply">Apply</Link>. If no run has started by itself, start one: it brings the services along.
        </li>
      </ol>
    </div>
  );
}

function UpdatesPage() {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const st = useQuery({
    queryKey: ["update"],
    queryFn: () => call(api.update.$get()),
    // while Loge swaps itself the panel is away for a while: keep asking
    refetchInterval: (q) => {
      const d = q.state.data;
      const moving = d && (d.swapping || d.running || d.plan?.status === "swapping" || d.plan?.status === "applying");
      return busy || moving || d?.checking || q.state.error ? 2000 : false;
    },
    retry: false,
  });
  const d = st.data;
  const seen = useRef(d?.current);
  // A new version answering: reload the page so the UI matches the new server.
  useEffect(() => {
    if (!d) return;
    if (seen.current && seen.current !== d.current) window.location.reload();
    seen.current = d.current;
    if (busy && !d.swapping && !d.running && d.plan?.status !== "swapping" && d.plan?.status !== "applying")
      setBusy(false);
  }, [d, busy]);

  const check = useMutation({
    mutationFn: () => call(api.update.check.$post()),
    onSettled: () => qc.invalidateQueries({ queryKey: ["update"] }),
  });
  const start = useMutation({
    mutationFn: (version: string) => call(api.update.start.$post({ json: { version } })),
    onSuccess: () => setBusy(true),
    onSettled: () => qc.invalidateQueries({ queryKey: ["update"] }),
  });
  const back = useMutation({
    mutationFn: () => call(api.update.rollback.$post()),
    onSuccess: () => setBusy(true),
    onSettled: () => qc.invalidateQueries({ queryKey: ["update"] }),
  });
  const again = useMutation({
    mutationFn: () => call(api.apply.$post()),
    onSuccess: () => setBusy(true),
    onSettled: () => qc.invalidateQueries({ queryKey: ["update"] }),
  });
  const [summary, setSummary] = useState<RunSummary | null>(null);

  if (!d)
    return (
      <>
        <PageHead title="Updates" />
        {st.error && !busy ? <Notice kind="error">{errText(st.error)}</Notice> : <Spinner />}
      </>
    );

  const plan = d.plan;
  const checkingNow = check.isPending || d.checking;
  const moving = busy || d.swapping || plan?.status === "swapping" || plan?.status === "applying" || !!d.running;
  const latest = d.check?.latest;

  return (
    <>
      <PageHead title="Updates">
        This is Loge <b>{d.current}</b>
        {d.image ? <span className="muted mono"> {d.image}</span> : null}
      </PageHead>
      {!d.inContainer ? (
        <Notice kind="warn">
          Loge runs directly on this host, not in a container: update it the way you installed it.
        </Notice>
      ) : null}
      {d.compose?.swapped && !latest ? (
        <div id="compose-swapped">
          <Notice kind="warn">
            Loge runs under Compose, but got its present version without it (from this page, or by another tool). Set
            the image to <code>{d.image}</code> in your Compose file
            {d.compose.files ? <FileName name={d.compose.files} /> : null}. Otherwise the next change to that file can
            bring an older Loge back, on data the newer one has used already.
          </Notice>
        </div>
      ) : null}
      {d.check?.error ? <Notice kind="warn">Release check: {d.check.error}</Notice> : null}
      {check.error ? <Notice kind="error">{errText(check.error)}</Notice> : null}

      {!moving ? (
        <section className="card">
          {checkingNow ? (
            <p id="checking">
              <Spinner /> Checking for a new release…
            </p>
          ) : latest ? (
            <div id="available">
              <h2>Loge {latest.version} is available</h2>
              {latest.changes.length ? (
                <table>
                  <thead>
                    <tr>
                      <th>Changes</th>
                      <th>now</th>
                      <th>new</th>
                    </tr>
                  </thead>
                  <tbody>
                    {latest.changes.map((x) => (
                      <tr key={x.what}>
                        <td>{x.what}</td>
                        <td>{x.from ?? "–"}</td>
                        <td>{x.to ?? "removed"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p>The services keep their versions; only Loge itself changes.</p>
              )}
              {latest.notes ? (
                <p>
                  <a href={latest.notes} target="_blank" rel="noreferrer">
                    Release notes
                  </a>
                </p>
              ) : null}
              {d.compose ? (
                <ByCompose compose={d.compose} image={latest.image} />
              ) : (
                <>
                  <p className="muted">
                    The panel is away for about a minute while Loge restarts. Each service with a new version restarts
                    once; its data is copied first, so you can roll back.
                  </p>
                  {start.error ? <Notice kind="error">{errText(start.error)}</Notice> : null}
                  <div className="actions">
                    <button
                      type="button"
                      id="update"
                      className="primary"
                      disabled={!d.inContainer || start.isPending}
                      onClick={() => start.mutate(latest.version)}
                    >
                      {start.isPending ? <Spinner /> : `Update to ${latest.version}`}
                    </button>
                  </div>
                </>
              )}
            </div>
          ) : (
            <>
              <h2 id="uptodate">
                {!d.check
                  ? "Not checked yet."
                  : d.check.error
                    ? "The last check did not work."
                    : d.image && !isRelease(d.image)
                      ? "No newer release found."
                      : "Loge is up to date."}
              </h2>
              {d.check && !d.check.error && d.image && !isRelease(d.image) ? (
                <ByHand current={d.current} image={d.image} compose={d.compose} />
              ) : null}
            </>
          )}
          <div className="between checked">
            <small className="muted">{d.check ? `Last checked ${when(d.check.at)}` : ""}</small>
            <button type="button" id="check" onClick={() => check.mutate()} disabled={checkingNow || !d.inContainer}>
              {checkingNow ? <Spinner /> : "Check now"}
            </button>
          </div>
        </section>
      ) : null}

      {moving || plan ? (
        <section className="card" id="progress">
          <h2>
            {plan?.kind === "rollback" ? "Rollback" : "Update"}
            {plan ? ` ${plan.from} → ${plan.to}` : ""}
          </h2>
          {st.error && moving ? (
            <p>
              <Spinner /> Loge is restarting…
            </p>
          ) : null}
          {plan?.status === "swapping" ? (
            <p>
              <Spinner /> Swapping the Loge container…
            </p>
          ) : null}
          {plan?.status === "failed" ? <Notice kind="error">{plan.detail}</Notice> : null}
          {again.error ? <Notice kind="error">{errText(again.error)}</Notice> : null}
          {plan?.status === "failed" && plan.swapped && plan.to === d.current && !moving ? (
            <div className="actions">
              <button
                type="button"
                id="again"
                className="primary"
                onClick={() => again.mutate()}
                disabled={again.isPending}
              >
                {again.isPending ? <Spinner /> : "Apply again"}
              </button>
            </div>
          ) : null}
          {plan?.status === "done" ? (
            <Notice kind={plan.result?.failed ? "warn" : "ok"}>
              {plan.kind === "rollback" ? "Rolled back" : "Updated"} to Loge {plan.to} on {when(plan.done)}
              {plan.result ? `: ${plan.result.changed} changed, ${plan.result.failed} failed` : ""}.
              {plan.detail ? ` ${plan.detail}` : ""}
            </Notice>
          ) : null}
          {plan?.log.length ? (
            <details open={plan.status !== "done"} className="runlog">
              <summary>Swap log</summary>
              <pre>{plan.log.join("\n")}</pre>
            </details>
          ) : null}
          {d.running === "update" || d.running === "rollback" || (d.running === "apply" && plan?.swapped) ? (
            <RunLog
              onDone={(s) => {
                setSummary(s);
                void qc.invalidateQueries();
              }}
            />
          ) : null}
          {summary ? <Results summary={summary} /> : null}
        </section>
      ) : null}

      {d.rollback && !moving ? (
        <section className="card" id="rollback-card">
          <h2>Roll back to {d.rollback.version}</h2>
          <p>
            Settings, accounts and the data of the services that got a new version go back to how they were before the
            update on {when(d.rollback.since)}. Changes made since then (new requests, watched state) are lost.
          </p>
          {d.compose ? (
            <p id="rollback-compose">
              Loge runs under Compose: afterwards set the image to version {d.rollback.version} in your Compose file,
              too.
            </p>
          ) : null}
          {back.error ? <Notice kind="error">{errText(back.error)}</Notice> : null}
          <div className="actions">
            <button
              type="button"
              id="rollback"
              onClick={() =>
                confirm(`Roll back to Loge ${d.rollback?.version}? Changes since the update are lost.`) && back.mutate()
              }
              disabled={back.isPending}
            >
              {back.isPending ? <Spinner /> : `Roll back to ${d.rollback.version}`}
            </button>
          </div>
        </section>
      ) : null}

      {d.history.length ? (
        <section className="card">
          <h2>History</h2>
          <ul className="log-rows" id="history">
            {d.history.map((h) => (
              <li key={h.at}>
                <span className={`dot ${h.status === "done" && !h.result?.failed ? "ok" : "bad"}`} />
                <div>
                  <b>
                    {h.kind === "rollback" ? "Rollback" : "Update"} {h.from} → {h.to}
                  </b>
                  <small>{h.detail ?? (h.result ? `${h.result.changed} changed` : "")}</small>
                </div>
                <time>{when(h.done ?? h.at)}</time>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {!moving ? <BackupCard /> : null}
    </>
  );
}
