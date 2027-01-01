// Starting an engine run and following it over SSE; the result table.
import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { goOnWithout, META, type PluginId, serviceName } from "../../../src/plugins/meta.ts";
import type { Progress } from "../../../src/progress.ts";
import {
  ApiError,
  api,
  apiToken,
  call,
  configQuery,
  errorOf,
  errText,
  type RunSummary,
  TOKEN_HEADER,
} from "../lib/api.ts";
import { detailText, failedText, progressText, QUIET_MS, QUIET_TEXT, statusText, stepText } from "../lib/runText.ts";
import { saveText } from "../lib/save.ts";
import { Checks, Notice, Spinner } from "./form.tsx";
import { PageHead } from "./page.tsx";

type Row = RunSummary["results"][number];
type RunState = { running: string | null; id: string | null; last: RunSummary | null; pending: boolean };

/** The run's steps in four groups a person can read at a glance; each opens to its rows. */
const GROUPS: { id: string; title: string; has: (r: Row) => boolean; sum: (rows: Row[]) => string }[] = [
  {
    id: "storage",
    title: "Storage",
    has: (r) => r.service === "storage",
    sum: (rows) => {
      const bad = rows.find((r) => r.status === "failed");
      return !bad ? "folders ready, write test passed" : bad.step === "media folder" ? "not there" : "cannot write";
    },
  },
  {
    id: "containers",
    title: "Containers",
    has: (r) => r.step === "container" || r.step === "port",
    sum: (rows) => {
      const n = (re: RegExp) => rows.filter((r) => re.test(r.detail ?? "")).length;
      const parts = [
        [n(/^created/), "created"],
        [n(/^recreated/), "updated"],
        [n(/^stopped/), "stopped"],
        [n(/^started/), "started"],
        [rows.filter((r) => r.status === "ok" && r.detail !== "started").length, "unchanged"],
        [rows.filter((r) => r.status === "failed").length, "failed"],
      ] as const;
      return parts
        .filter(([k]) => k)
        .map(([k, w]) => `${k} ${w}`)
        .join(", ");
    },
  },
  {
    id: "services",
    title: "Services",
    has: (r) => r.step === "health",
    sum: (rows) => {
      const bad = rows.filter((r) => r.status === "failed").length;
      return bad ? `${bad} of ${rows.length} not responding` : `${rows.length} running`;
    },
  },
  {
    id: "setup",
    title: "Setup",
    has: () => true,
    sum: (rows) => {
      const bad = rows.filter((r) => r.status === "failed").length;
      const changed = rows.filter((r) => r.status === "done").length;
      const held = rows.filter((r) => r.status === "skipped" && r.detail?.startsWith("not healthy: ")).length;
      return `${rows.length} steps${changed ? `, ${changed} changed` : ""}${held ? `, ${held} skipped` : ""}${bad ? `, ${bad} failed` : ""}`;
    },
  },
];

function Group(p: { title: string; summary: string; failed: boolean; children: ReactNode; id: string }) {
  return (
    <details className={`group ${p.failed ? "bad" : "good"}`} open={p.failed} id={`group-${p.id}`}>
      <summary>
        <span className={`dot ${p.failed ? "bad" : "ok"}`} />
        <b>{p.title}</b>
        <span className="muted">{p.summary}</span>
      </summary>
      {p.children}
    </details>
  );
}

function Rows(p: { rows: Row[] }) {
  return (
    <table className="steps-done">
      <tbody>
        {p.rows.map((r) => (
          <tr key={`${r.service}/${r.step}`} className={r.status}>
            <td>{serviceName(r.service)}</td>
            <td>{stepText(r.step)}</td>
            <td>
              <span className={`badge ${r.status}`}>{statusText(r.status)}</span>
            </td>
            <td className="detail">{detailText(r)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Results({ summary: s }: { summary: RunSummary }) {
  const left = [...s.results];
  const groups = GROUPS.map((g) => {
    const rows = left.filter(g.has);
    for (const r of rows) left.splice(left.indexOf(r), 1);
    return { g, rows };
  }).filter((x) => x.rows.length);
  return (
    <div className="results">
      <p className={s.failed ? "bad" : "good"}>
        {s.failed ? `${s.failed} failed` : "All green"} · {Math.round(s.seconds)} s
      </p>
      {s.results
        .filter((r) => r.status !== "failed" && r.detail?.startsWith("warning: "))
        .map((r) => (
          <Notice key={`${r.service}/${r.step}`} kind="warn">
            {r.detail?.slice("warning: ".length)}
          </Notice>
        ))}
      {groups.map(({ g, rows }) => (
        <Group
          key={g.id}
          id={g.id}
          title={g.title}
          summary={g.sum(rows)}
          failed={rows.some((r) => r.status === "failed")}
        >
          <Rows rows={rows} />
        </Group>
      ))}
      {s.checks?.length ? (
        <Group
          id="checks"
          title="Checks"
          summary={`${s.checks.filter((x) => x.ok).length} of ${s.checks.length} passed`}
          failed={s.checks.some((x) => !x.ok)}
        >
          <Checks lines={s.checks.map((x) => ({ ok: x.ok, text: `${x.name}${x.detail ? `: ${x.detail}` : ""}` }))} />
        </Group>
      ) : null}
    </div>
  );
}

async function saveRunLog(name: string): Promise<void> {
  const res = await api.run.logs[":name"].$get({ param: { name } });
  // the log is text, an error is JSON like everywhere
  if (!res.ok) throw await errorOf(res as { status: number; json(): Promise<unknown> });
  saveText(`loge-${name}`, await res.text());
}

/** The log of the run on screen as a file, and those of the runs before it. */
function RunLogs(p: { log?: string }) {
  const list = useQuery({ queryKey: ["run-logs", p.log], queryFn: () => call(api.run.logs.$get()) });
  const save = useMutation({ mutationFn: saveRunLog });
  const older = list.data?.filter((f) => f.name !== p.log) ?? [];
  if (!p.log && !older.length) return null;
  return (
    <div className="runlogs">
      {p.log ? (
        <button type="button" className="ghost" id="run-log" onClick={() => p.log && save.mutate(p.log)}>
          Download log
        </button>
      ) : null}
      {older.length ? (
        <details className="advanced" id="older-logs">
          <summary>Logs of earlier runs</summary>
          <ul className="log-rows">
            {older.map((f) => (
              <li key={f.name}>
                <time dateTime={f.at}>{new Date(f.at).toLocaleString()}</time>
                <span className="grow">{f.kind}</span>
                <button type="button" className="ghost" onClick={() => save.mutate(f.name)}>
                  Download
                </button>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {save.error ? <Notice kind="error">{errText(save.error)}</Notice> : null}
    </div>
  );
}

/** Read a server-sent event stream with fetch; resolves when the server ends it. */
async function followEvents(
  url: string,
  signal: AbortSignal,
  on: (event: string, data: string) => void,
): Promise<void> {
  const res = await fetch(url, {
    signal,
    credentials: "same-origin",
    headers: { Accept: "text/event-stream", [TOKEN_HEADER]: apiToken.get() },
  });
  if (!res.ok || !res.body) throw new Error(`${res.status}`);
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += value.replaceAll("\r\n", "\n");
    for (let end = buf.indexOf("\n\n"); end >= 0; end = buf.indexOf("\n\n")) {
      const block = buf.slice(0, end);
      buf = buf.slice(end + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      on(event, data.join("\n"));
    }
  }
}

export function RunLog(p: { onDone: (s: RunSummary | null) => void }) {
  const [lines, setLines] = useState<string[]>([]);
  const [now, setNow] = useState<Progress | null>(null);
  const [quiet, setQuiet] = useState(false);
  const box = useRef<HTMLPreElement>(null);
  const done = useRef(p.onDone);
  done.current = p.onDone;
  useEffect(() => {
    // not EventSource: it cannot send the API token header
    const stop = new AbortController();
    let finished = false;
    const finish = (s: RunSummary | null) => {
      if (finished) return;
      finished = true;
      stop.abort();
      done.current(s);
    };
    followEvents("/api/run/events", stop.signal, (event, data) => {
      if (event === "log") setLines((l) => [...l, data]);
      else if (event === "progress") setNow(JSON.parse(data) as Progress);
      else if (event === "done") finish(data && data !== "null" ? (JSON.parse(data) as RunSummary) : null);
    }).then(
      () => finish(null),
      () => stop.signal.aborted || finish(null),
    );
    return () => {
      finished = true;
      stop.abort();
    };
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll down whenever new text arrives
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines]);
  // every bit that comes in is told: none for a while, in the middle of a download, is a line that is down
  useEffect(() => {
    setQuiet(false);
    if (now?.stage !== "images" || !now.loading) return;
    const timer = setTimeout(() => setQuiet(true), QUIET_MS);
    return () => clearTimeout(timer);
  }, [now]);
  return (
    <>
      {now ? (
        <div id="run-now">
          <p>{progressText(now)}</p>
          {now.stage === "images" ? (
            <progress aria-label="Services downloaded" value={now.ready} max={now.total} />
          ) : null}
          {quiet ? (
            <Notice kind="warn">
              <span id="run-quiet">{QUIET_TEXT}</span>
            </Notice>
          ) : null}
        </div>
      ) : null}
      <details open className="runlog">
        <summary>
          <Spinner /> Working…
        </summary>
        <pre ref={box}>{lines.join("\n")}</pre>
      </details>
    </>
  );
}

/** A plugin's title inside a sentence. */
const inText = (id: PluginId) =>
  id === "player" ? "Loge's player" : META[id].title.charAt(0).toLowerCase() + META[id].title.slice(1);

/** Start (or re-attach to) a run and show its log and results. */
export function RunPanel(p: {
  kind: "apply" | "test";
  label: string;
  intro: string;
  /**
   * Apply by itself when the saved settings are not applied yet. The server decides (POST /apply/auto), so a reload, a
   * second tab or another device follows the run that goes, or shows the result for these settings, and starts nothing.
   */
  autostart?: boolean;
  /** say so when saved changes wait for a run, instead of showing the result of the last one */
  pending?: boolean;
  next?: { label: string; go: () => void };
  /** a way on when nothing but optional checks failed (the final test: streaming that does not play yet) */
  without?: { label: string; note: string; go: () => void };
  /**
   * The setup: when nothing but optional services failed, offer to go on without them. They are switched off, then an
   * Apply runs here and leads to `next` once it passed; or `apply` leads to the page that applies.
   */
  skip?: { apply?: () => void };
  /** a way back while no run goes (Sources: change what was picked) */
  back?: { label: string; go: () => void };
  /** part of another page: a card with a heading of its own instead of the page's */
  embedded?: boolean;
  /** shown under the card once the run passed (the final test: how to watch now) */
  passed?: ReactNode;
}) {
  const qc = useQueryClient();
  const [phase, setPhase] = useState<"loading" | "idle" | "running" | "lost" | "done">("loading");
  const [summary, setSummary] = useState<RunSummary | null>(null);
  const [err, setErr] = useState("");
  /** the settings page: something was saved since the last run, whose result says nothing about it then */
  const [unapplied, setUnapplied] = useState(false);
  /** a run went on this page: only then is its end news */
  const [followed, setFollowed] = useState(false);
  /** Stays while the buttons come and go, so it keeps the focus of the one that was pressed. */
  const status = useRef<HTMLDivElement>(null);
  /** a start is on its way: a second press must not start another run */
  const [starting, setStarting] = useState(false);

  const { data: cfg } = useSuspenseQuery(configQuery);
  /** "Continue without …" was pressed: lead on by itself once that run passed */
  const goOn = useRef(false);
  /** The run on screen. The server gives each run an id, so no other run's result can pass for this one's. */
  const run = useRef<{ kind: string; id: string | null }>({ kind: p.kind, id: null });

  /** The run is over. Only its own result counts: the final test's "Finish" depends on it. */
  const settle = (s: RunSummary | null) => {
    void qc.invalidateQueries();
    if (s && s.kind === p.kind && s.id === run.current.id) {
      setErr("");
      setSummary(s);
      setPhase("done");
      if (goOn.current && s.failed === 0) p.next?.go();
      goOn.current = false;
      return;
    }
    goOn.current = false;
    setPhase("idle");
    if (run.current.kind === p.kind)
      setErr("There is no result for this run: it did not finish, or another run came after it. Run it again.");
  };

  const attach = (kind: string, id: string | null) => {
    run.current = { kind, id };
    setFollowed(true);
    setUnapplied(false);
    setPhase("running");
  };
  const start = async () => {
    if (starting) return;
    status.current?.focus({ preventScroll: true });
    setStarting(true);
    setErr("");
    setSummary(null);
    try {
      const { id } = await call(p.kind === "apply" ? api.apply.$post() : api.test.$post());
      attach(p.kind, id);
    } catch (e) {
      // another tab or device started one meanwhile: follow that one instead of showing an error
      const r = e instanceof ApiError && e.status === 409 ? await call(api.run.$get()).catch(() => null) : null;
      if (r?.running) attach(r.running, r.id);
      else {
        setPhase("idle");
        setErr(errText(e));
      }
    } finally {
      setStarting(false);
    }
  };
  const goOnWithoutThem = async () => {
    if (starting || !off) return;
    status.current?.focus({ preventScroll: true });
    setStarting(true);
    setErr("");
    try {
      const { config } = await qc.fetchQuery({ ...configQuery, staleTime: 0 });
      const services = off.flatMap((id) => META[id].skippable ?? []);
      const adopt = config.adopt ?? {};
      await call(
        api.config.$put({
          json: {
            plugins: (config.plugins ?? []).filter((id) => !off.includes(id)),
            // the user's own container of such a service: it cannot stay adopted without the plugin, and is left alone
            ...(services.some((s) => s in adopt)
              ? { adopt: Object.fromEntries(Object.entries(adopt).filter(([s]) => !services.includes(s))) }
              : {}),
            ...(p.skip?.apply ? { step: "/apply" } : {}),
          },
        }),
      );
      await qc.invalidateQueries({ queryKey: ["config"] });
    } catch (e) {
      setErr(errText(e));
      return;
    } finally {
      setStarting(false);
    }
    if (p.skip?.apply) return p.skip.apply();
    goOn.current = true;
    await start();
  };
  const auto = async () => {
    try {
      const a = await call(api.apply.auto.$post());
      if (a.running) attach(a.running, a.id);
      else if (a.last) {
        run.current = { kind: "apply", id: a.last.id ?? null };
        setSummary(a.last);
        setPhase("done");
      } else setPhase("idle");
    } catch (e) {
      setPhase("idle");
      setErr(errText(e));
    }
  };
  // The log's connection ended before the run did (a sleeping phone, Loge restarting): ask until the panel answers, then
  // follow the run again or show how it ended.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per lost connection
  useEffect(() => {
    if (phase !== "lost") return;
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    const ask = async () => {
      let r: RunState;
      try {
        r = await call(api.run.$get());
      } catch {
        // also when the session ended meanwhile: the page asks for the login (SignInAgain), then this finds the run again
        if (!gone) timer = setTimeout(ask, 2000);
        return;
      }
      if (gone) return;
      if (r.running && r.id === run.current.id) setPhase("running");
      else settle(r.last);
    };
    timer = setTimeout(ask, 1000);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [phase]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once on mount
  useEffect(() => {
    let gone = false;
    call(api.run.$get()).then(
      (r) => {
        if (gone) return;
        if (r.running) attach(r.running, r.id);
        else if (p.autostart) void auto();
        else if (p.pending && r.pending) {
          setUnapplied(true);
          setPhase("idle");
        } else if (r.last && r.last.kind === p.kind) {
          setSummary(r.last);
          setPhase("done");
        } else setPhase("idle");
      },
      (e) => {
        if (gone) return;
        setPhase("idle");
        setErr(errText(e));
      },
    );
    return () => {
      gone = true;
    };
  }, []);
  const ok = phase === "done" && !!summary && summary.failed === 0;
  const failed = phase === "done" && !!summary && summary.failed > 0;
  const bad = summary?.checks?.filter((x) => !x.ok) ?? [];
  // `failed` counts the steps too: every single failure has to be an optional check
  const failedSteps = failed ? summary.results.filter((r) => r.status === "failed").map((r) => r.service) : [];
  const off = p.skip ? goOnWithout(failedSteps, cfg.config.plugins ?? [], cfg.config.content ?? []) : undefined;
  const offTitles = new Intl.ListFormat("en").format((off ?? []).map((id) => inText(id)));
  const onlyOptional = failed && bad.length === summary.failed && bad.every((x) => x.optional);

  return (
    <>
      {p.embedded ? null : <PageHead title={p.label} />}
      <section className="card" id={p.embedded ? "run-card" : undefined}>
        {p.embedded ? <h2>{p.label}</h2> : null}
        <p>{p.intro}</p>
        <div role="status" id="run-status" ref={status} tabIndex={-1}>
          {phase === "lost" ? (
            <p>
              <Spinner /> The connection was interrupted. Reconnecting…
            </p>
          ) : (
            <span className="sr-only">
              {phase === "running"
                ? "Loge is working."
                : phase === "done" && summary && followed
                  ? summary.failed
                    ? `Finished, ${summary.failed} failed.`
                    : "Finished, everything worked."
                  : ""}
            </span>
          )}
        </div>
        {phase === "running" ? <RunLog onDone={(s) => (s ? settle(s) : setPhase("lost"))} /> : null}
        {unapplied && phase === "idle" ? (
          <Notice kind="warn">
            <p id="unapplied">
              Your saved changes are not applied yet. Press “{p.label}” to bring the services in line with them.
            </p>
          </Notice>
        ) : null}
        {failed && p.kind === "apply" ? (
          <Notice kind="warn">
            <p id="run-failed">{failedText(summary.results, summary.checks)}</p>
          </Notice>
        ) : null}
        {off ? (
          <Notice kind="warn">
            <p id="skip-note">
              Everything else works. You can go on without {offTitles} for now. Once the problem is solved, you can
              switch this on again in the settings, under “What for”.
              {off.includes("player") ? " Until then, films and series play in Jellyfin." : ""}
            </p>
          </Notice>
        ) : null}
        {onlyOptional && p.without ? (
          <Notice kind="warn">
            <p id="without-note">{p.without.note}</p>
          </Notice>
        ) : null}
        {phase === "done" && summary ? <Results summary={summary} /> : null}
        {phase === "done" && summary ? <RunLogs log={summary.log} /> : null}
        {err ? <Notice kind="error">{err}</Notice> : null}
        <div className="actions">
          {(phase === "idle" || phase === "done") && p.back ? (
            <button type="button" id="back" onClick={p.back.go}>
              {p.back.label}
            </button>
          ) : null}
          {phase === "idle" || phase === "done" ? (
            <button type="button" id="run" className={ok ? "" : "primary"} onClick={start} disabled={starting}>
              {starting ? <Spinner /> : null}
              {phase === "done" ? (failed ? "Try again" : "Run again") : p.embedded ? "Apply now" : p.label}
            </button>
          ) : null}
          {off ? (
            <button type="button" id="skip" onClick={goOnWithoutThem} disabled={starting}>
              Continue without {offTitles}
            </button>
          ) : null}
          {onlyOptional && p.without ? (
            <button type="button" id="without" onClick={p.without.go} disabled={starting}>
              {p.without.label}
            </button>
          ) : null}
          {ok && p.next ? (
            <button type="button" id="next" className="primary" onClick={p.next.go}>
              {p.next.label}
            </button>
          ) : null}
        </div>
      </section>
      {ok ? p.passed : null}
    </>
  );
}
