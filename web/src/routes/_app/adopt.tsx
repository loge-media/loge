// Existing stack (UX5, UX5.1): Jellyfin, Sonarr, Radarr, Prowlarr, Bazarr and requests-app (Seerr, Jellyseerr) containers
// that already run on this host, found by image. The user picks which ones Loge uses instead of creating its own; the
// report says what Loge would add and change. In the wizard the step shows only when the scan found something (or an
// adoption is saved): an empty scan goes straight on, a failed one says so and stays.
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { adoptQuery, api, call, errText } from "../../lib/api.ts";
import { showsAdopt } from "../../lib/steps.ts";
import { Field, Notice, Spinner } from "../../ui/form.tsx";
import { PageHead, Saved, usePage } from "../../ui/page.tsx";
import { Term } from "../../ui/term.tsx";

export const Route = createFileRoute("/_app/adopt")({ component: AdoptPage });

const IDS = ["jellyfin", "sonarr", "radarr", "prowlarr", "bazarr", "seerr"] as const;
type Id = (typeof IDS)[number];
type Choice = Partial<Record<Id, { container: string; connect: boolean; languageProfile?: boolean }>>;
const TITLE: Record<Id, string> = {
  jellyfin: "Jellyfin",
  sonarr: "Sonarr",
  radarr: "Radarr",
  prowlarr: "Prowlarr",
  bazarr: "Bazarr (subtitles)",
  seerr: "Requests (Seerr)",
};
const OWN: Record<Id, string> = { ...TITLE, bazarr: "Bazarr", seerr: "Seerr" };

function AdoptPage() {
  const page = usePage("/adopt");
  const first = useQuery(adoptQuery);
  const nav = useNavigate();
  const [choice, setChoice] = useState<Choice | undefined>(undefined);
  const [key, setKey] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  // the saved choice; on the first run (nothing saved yet) what Loge suggests
  const start: Choice | undefined = first.data
    ? Object.keys(first.data.configured).length || page.chose("adopt") || !page.wizard
      ? first.data.configured
      : first.data.suggested
    : undefined;
  const sel = choice ?? start;
  const report = useQuery({
    queryKey: ["adopt", "check", sel],
    queryFn: () => call(api.adopt.check.$post({ json: { adopt: sel ?? {} } })),
    enabled: !!sel,
    placeholderData: (prev) => prev,
  });
  const r = report.data ?? first.data;

  const set = (id: Id, v: { container: string; connect: boolean; languageProfile?: boolean } | undefined) => {
    const next: Choice = { ...sel };
    if (v) next[id] = v;
    else delete next[id];
    setChoice(next);
  };
  // both views of the host: what is saved, and the choice on screen
  const again = () => Promise.all([first.refetch(), report.refetch()]);
  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      await call(
        api.config.$put({
          json: { adopt: sel ?? {}, ...(key.trim() ? { secrets: { jellyfinKey: key.trim() } } : {}), step: page.next },
        }),
      );
      await page.onSaved();
      // the key is stored now: the field would only invite pasting it a second time
      setKey("");
      await again();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  // Nothing found and nothing saved: nothing to decide here. The wizard goes on (page.next leaves this step out by now).
  const skipping = page.wizard && !first.isError && !!first.data && !showsAdopt(first.data);
  const skipped = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, when the empty scan is in
  useEffect(() => {
    if (!skipping || skipped.current) return;
    skipped.current = true;
    call(api.config.$put({ json: { step: page.next } })).then(
      () => nav({ to: page.next, replace: true }),
      (e) => setErr(errText(e)),
    );
  }, [skipping]);
  // Without the scan there is no choice either; going on means Loge creates its own services.
  const withoutScan = async () => {
    if (
      !confirm(
        "Continue without knowing what runs on this host? Loge then creates its own Jellyfin and the other services. If you already run some of them here, their ports may clash and Install fails.",
      )
    )
      return;
    setErr("");
    try {
      await call(api.config.$put({ json: { adopt: {}, step: page.next } }));
      await page.onSaved();
    } catch (e) {
      setErr(errText(e));
    }
  };
  if (first.isPending || (skipping && !err))
    return (
      <>
        <PageHead title="Existing stack" />
        <p>
          <Spinner /> Looking for media containers on this host…
        </p>
      </>
    );
  if (first.error || !r)
    return (
      <>
        <PageHead title="Existing stack" />
        <Notice kind="error">
          <p id="scan-failed">
            <b>Loge could not look for containers on this host.</b> Docker answered: <code>{errText(first.error)}</code>
          </p>
          <p>
            This is not the same as finding none. Usually Docker's socket is not mounted into the Loge container, or
            Loge may not read it (see the README's install command). Fix that, then look again. Install needs Docker
            too.
          </p>
        </Notice>
        {err ? <Notice kind="error">{err}</Notice> : null}
        <div className="actions">
          {page.wizard ? (
            <button type="button" id="without-scan" onClick={withoutScan}>
              Continue without
            </button>
          ) : null}
          <button
            type="button"
            className="primary"
            id="look-again"
            onClick={() => again()}
            disabled={first.isFetching || report.isFetching}
          >
            {first.isFetching || report.isFetching ? <Spinner /> : null} Look again
          </button>
        </div>
      </>
    );

  const candidates = (id: Id) => r.found.filter((f) => f.kind === id);
  const jf = r.found.find((f) => f.name === sel?.jellyfin?.container);
  return (
    <>
      <PageHead title="Existing stack">
        Media containers that already run on this host
        <Term id="existing" />, and which of them Loge uses.
      </PageHead>
      <Saved show={page.saved}>Saved. Apply to use these containers.</Saved>
      <section className="card">
        {!r.found.length ? (
          <p>
            No Jellyfin, Sonarr, Radarr, Prowlarr, Bazarr or Seerr runs on this host besides Loge's. Loge sets up its
            own.
            {r.clashes?.length ? " But other containers hold ports that Loge's services need: see below." : ""}
          </p>
        ) : (
          <>
            <p>
              These run on this host already. Loge can use them instead of creating its own: it reads their API keys
              <Term id="apiKey" /> and adds what it needs inside the apps, as listed below. It never pulls, recreates,
              stops or removes a container it did not create, and never restarts one through Docker.
            </p>
            {IDS.filter((id) => candidates(id).length).map((id) => {
              const cur = sel?.[id];
              const f = r.found.find((x) => x.name === cur?.container);
              return (
                <Field key={id} label={TITLE[id]}>
                  <select
                    id={`adopt-${id}`}
                    value={cur?.container ?? ""}
                    onChange={(e) =>
                      set(id, e.target.value ? { container: e.target.value, connect: cur?.connect ?? true } : undefined)
                    }
                  >
                    <option value="">Loge's own {OWN[id]}</option>
                    {candidates(id).map((c) => (
                      <option key={c.name} value={c.name} disabled={!!c.blocked && c.name !== cur?.container}>
                        yours: {c.name} ({c.image.split("/").pop()}, {c.state}){c.blocked ? ", cannot be used" : ""}
                      </option>
                    ))}
                  </select>
                  {cur && f?.route && !f.route.onLoge && f.route.canConnect ? (
                    <label className="check">
                      <input
                        type="checkbox"
                        checked={cur.connect}
                        onChange={() => set(id, { ...cur, connect: !cur.connect })}
                      />
                      {/* one span: in the flex label each loose text piece became its own column */}
                      <span>
                        Connect it to Loge's network (no restart; undo with{" "}
                        <code>docker network disconnect loge {cur.container}</code>)
                        {f.route.hostPort ? "" : ". Without it Loge cannot reach it: it publishes no port."}
                      </span>
                    </label>
                  ) : null}
                  {cur && id === "bazarr" ? (
                    <label className="check">
                      <input
                        type="checkbox"
                        id="adopt-bazarr-profile"
                        checked={!!cur.languageProfile}
                        onChange={() => set(id, { ...cur, languageProfile: !cur.languageProfile })}
                      />
                      <span>
                        Add Loge's language profile if it has none (the languages from "Language and region", as the
                        default for new series and films). A Bazarr that already has a profile is left as it is.
                      </span>
                    </label>
                  ) : null}
                  {f?.key ? (
                    <small className={f.key.ok ? "muted" : ""}>
                      API key {f.key.detail.replace("; paste one in the panel", "; paste one below")}
                    </small>
                  ) : null}
                  {!cur
                    ? candidates(id)
                        .filter((c) => c.blocked)
                        .map((c) => (
                          <small key={c.name}>
                            {c.name}: {c.blocked}.
                          </small>
                        ))
                    : null}
                </Field>
              );
            })}
            {jf?.key && !jf.key.ok ? (
              <Field
                label="Jellyfin API key"
                hint={
                  jf.key.saved ? (
                    <span id="jellyfin-key-saved">Saved. Paste a new one only to replace it.</span>
                  ) : (
                    "Jellyfin → Dashboard → API Keys → +, then paste it here."
                  )
                }
              >
                <input
                  id="jellyfin-key"
                  type="password"
                  autoComplete="off"
                  value={key}
                  placeholder={jf.key.saved ? "•".repeat(12) : undefined}
                  onChange={(e) => setKey(e.target.value)}
                />
              </Field>
            ) : null}

            <h3>Found</h3>
            <div className="rows">
              {r.found.map((f) => (
                <div className="found" key={f.name}>
                  <div>
                    <b>{f.name}</b>
                    <small>
                      {f.title} · {f.state}
                      {f.compose ? ` · Compose ${f.compose}` : ""}
                    </small>
                    {f.blocked || !f.adoptable ? <small>{f.blocked ? "cannot be used" : "left as it is"}</small> : null}
                  </div>
                  <div className="mono">
                    <span>{f.image}</span>
                    <span>
                      networks {f.networks.join(", ")} · ports {f.ports.join(", ") || "none"}
                    </span>
                    {f.mounts.map((m) => (
                      <span key={m}>{m}</span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </section>
      {Object.keys(sel ?? {}).length ? (
        <section className="card">
          <h2>What Loge does with this {report.isFetching ? <Spinner /> : null}</h2>
          {r.add.length ? (
            <p>
              Loge's own containers: {r.add.map((a) => `${a.id}${a.exists ? "" : " (new)"}`).join(", ")}. Nothing else
              is created.
            </p>
          ) : null}
          {r.changes.length ? (
            <>
              <p>In your containers Loge will:</p>
              <ul className="bullets">
                {r.changes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </>
          ) : null}
        </section>
      ) : null}
      {r.problems.map((p) => (
        <Notice key={p} kind="warn">
          {p}
        </Notice>
      ))}
      {err ? <Notice kind="error">{err}</Notice> : null}
      <div className="actions">
        <button type="button" onClick={() => again()}>
          Look again
        </button>
        <button type="button" id="save" className="primary" disabled={busy || first.isFetching} onClick={save}>
          {busy ? <Spinner /> : page.saveLabel}
        </button>
      </div>
    </>
  );
}
