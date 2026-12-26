// Doctor: `loge doctor` in the panel. The checks only read; a fix is one of the panel's own actions, offered next to the
// check and run only after the person picks it and confirms what it changes. Nothing here touches an adopted container.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Fragment, useRef, useState } from "react";
import { AREAS, checkTitle, type Fix, fixEffect, fixLabel } from "../../../../src/diagnosis.ts";
import { serviceName } from "../../../../src/plugins/meta.ts";
import { api, call, errText } from "../../lib/api.ts";
import { Notice, Spinner } from "../../ui/form.tsx";
import { PageHead } from "../../ui/page.tsx";

export const Route = createFileRoute("/_app/doctor")({ component: DoctorPage });

const doctorQuery = {
  queryKey: ["doctor"],
  queryFn: () => call(api.doctor.$get()),
  // a diagnosis is a moment's picture: asked for again on "Check again" and after a fix, not in the background
  staleTime: Number.POSITIVE_INFINITY,
  // …and whenever the page is opened again: a fix on another page, or a run that ended meanwhile, may have changed it
  refetchOnMount: "always",
  retry: false,
} as const;

/** How long after a restart the checks run again. */
const RESTART_GRACE_MS = 4000;

type Check = Awaited<ReturnType<typeof doctorQuery.queryFn>>["checks"][number];

const fixKey = (f: Fix) => `${f.kind}:${"service" in f ? f.service : "job" in f ? f.job : "to" in f ? f.to : ""}`;
const dotOf = (c: Check) => (!c.ok ? "bad" : c.unknown ? "warn" : "ok");

/** Run the fix the person confirmed: an Apply or the final test opens its page, where the run is followed. */
function useFix(onDone: (text: string) => void) {
  const qc = useQueryClient();
  const nav = useNavigate();
  return useMutation({
    mutationFn: async (f: Fix) => {
      switch (f.kind) {
        case "apply":
          await call(api.apply.$post());
          await nav({ to: "/apply" });
          return "";
        case "test":
          await call(api.test.$post());
          await nav({ to: "/test" });
          return "";
        case "restart":
          await call(api.services[":id"].restart.$post({ param: { id: f.service } }));
          return `${serviceName(f.service)} was restarted. Check again in a moment to see whether it answers.`;
        case "job": {
          const r = await call(api.jobs[":id"].run.$post({ param: { id: f.job } }));
          return `The job ran: ${r.status}${r.detail ? `, ${r.detail}` : ""}.`;
        }
        case "page":
          return "";
      }
    },
    onSuccess: async (text, f) => {
      if (!text) return;
      onDone(text);
      // a restarted service needs a moment before its health URL answers
      if (f.kind === "restart") await new Promise((r) => setTimeout(r, RESTART_GRACE_MS));
      await qc.invalidateQueries({ queryKey: doctorQuery.queryKey });
    },
  });
}

function FixButton(p: {
  check: Check;
  id: string;
  picked: string | null;
  busy: boolean;
  onPick: (key: string | null) => void;
}) {
  const f = p.check.fix;
  if (!f) return null;
  if (f.kind === "page")
    return (
      <Link to={f.to} className="button fix">
        {fixLabel(f)}
      </Link>
    );
  const key = p.id;
  return (
    <button
      type="button"
      className={`fix${p.check.ok ? " ghost" : ""}`}
      aria-expanded={p.picked === key}
      // one fix at a time: another one picked meanwhile would get this one's answer
      disabled={p.busy}
      onClick={() => p.onPick(p.picked === key ? null : key)}
    >
      {fixLabel(f)}
    </button>
  );
}

/** Says what the picked fix changes before anything runs. */
function Confirm(p: { fix: Fix; busy: boolean; onRun: () => void; onCancel: () => void }) {
  return (
    <div className="notice warn confirm">
      <p>{fixEffect(p.fix)}</p>
      <div className="actions">
        <button type="button" className="primary" id="fix-run" onClick={p.onRun} disabled={p.busy}>
          {p.busy ? <Spinner /> : fixLabel(p.fix)}
        </button>
        <button type="button" className="ghost" onClick={p.onCancel} disabled={p.busy}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function Report(p: { text: string }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);
  const box = useRef<HTMLPreElement>(null);
  const copy = () =>
    (navigator.clipboard?.writeText(p.text) ?? Promise.reject(new Error("no clipboard"))).then(
      () => setCopied("yes"),
      () => {
        // no clipboard (plain HTTP on the LAN): select the text, so a long press or Ctrl+C copies it
        setCopied("no");
        const range = document.createRange();
        if (box.current) range.selectNodeContents(box.current);
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(range);
      },
    );
  return (
    <details className="advanced" id="report">
      <summary>Support report</summary>
      <p className="muted">
        The checks as text for an issue or a support chat. Keys and passwords are left out; servers, shares, domains,
        users, your own containers, sources and addresses are replaced by placeholders. Read it before you send it.
      </p>
      <div className="row">
        <button type="button" id="report-copy" onClick={copy}>
          {copied === "yes" ? "Copied" : "Copy report"}
        </button>
        {copied === "no" ? <span className="muted">Selected: copy it with Ctrl+C or a long press.</span> : null}
      </div>
      <pre className="cmd" id="report-text" ref={box}>
        {p.text}
      </pre>
    </details>
  );
}

function DoctorPage() {
  const qc = useQueryClient();
  const d = useQuery(doctorQuery);
  const [picked, setPicked] = useState<string | null>(null);
  const [done, setDone] = useState("");
  const fix = useFix((text) => {
    setPicked(null);
    setDone(text);
  });
  const again = () => {
    setDone("");
    fix.reset();
    void qc.invalidateQueries({ queryKey: doctorQuery.queryKey });
  };
  const checks = d.data?.checks ?? [];
  const failed = checks.filter((c) => !c.ok);
  const open = checks.filter((c) => c.ok && c.unknown);
  const pick = (key: string | null) => {
    setPicked(key);
    setDone("");
    fix.reset();
  };
  return (
    <>
      <PageHead title="Doctor">
        {!d.data
          ? "A look at everything Loge needs. It only reads; nothing changes until you pick a fix."
          : failed.length
            ? `${failed.length === 1 ? "One check needs" : `${failed.length} checks need`} a look. Nothing changes until you pick a fix.`
            : "Everything Loge checks is fine. Nothing was changed."}
      </PageHead>
      <div className="row">
        <button type="button" id="doctor-again" onClick={again} disabled={d.isFetching || fix.isPending}>
          {d.isFetching ? <Spinner /> : "Check again"}
        </button>
        {d.data ? (
          <span className="muted" id="doctor-at">
            Checked {new Date(d.data.at).toLocaleString()}
          </span>
        ) : null}
      </div>
      {d.error ? (
        <Notice kind="error">
          The checks did not finish: {errText(d.error)}. Check again; if it keeps failing, <code>loge doctor</code> on
          the host shows the same list (see the README, "Something wrong?").
        </Notice>
      ) : null}
      {done ? <Notice kind="ok">{done}</Notice> : null}
      {fix.error ? <Notice kind="error">The fix did not run: {errText(fix.error)}</Notice> : null}
      {!d.data && d.isFetching ? (
        <p>
          <Spinner /> Checking Docker, storage, services, sources and accounts…
        </p>
      ) : null}
      {d.data ? (
        <div className="stats" id="doctor-stats">
          <div className="stat">
            <b>
              <span className={`dot ${failed.length ? "bad" : "ok"}`} />
              {failed.length ? `${failed.length} failed` : "Nothing failed"}
            </b>
            <small>
              of {checks.length} checks{open.length ? `, ${open.length} not checked yet` : ""}
            </small>
          </div>
        </div>
      ) : null}
      {d.data
        ? AREAS.map((a) => {
            const mine = checks.filter((c) => c.area === a.id).sort((x, y) => Number(x.ok) - Number(y.ok));
            if (!mine.length) return null;
            const bad = mine.filter((c) => !c.ok).length;
            const unknown = mine.filter((c) => c.ok && c.unknown).length;
            return (
              <details className={`group ${bad ? "bad" : "good"}`} open={bad > 0} key={a.id} id={`area-${a.id}`}>
                <summary>
                  <span className={`dot ${bad ? "bad" : unknown ? "warn" : "ok"}`} />
                  <b>{a.title}</b>
                  <span className="muted">
                    {bad
                      ? `${bad} of ${mine.length} failed`
                      : unknown
                        ? `${unknown} of ${mine.length} not checked yet`
                        : `${mine.length} fine`}
                  </span>
                </summary>
                <div className="rows">
                  {mine.map((c, i) => {
                    // two failed steps of a run may share a name: the position keeps them apart
                    const key = `${a.id}#${i}|${c.name}|${c.fix ? fixKey(c.fix) : ""}`;
                    return (
                      <Fragment key={key}>
                        <div className={`svc job${c.ok ? "" : " unwell"}`} data-check={c.name}>
                          <div className="name">
                            <b>{checkTitle(c.name)}</b>
                          </div>
                          <div className="state">
                            <span>
                              <span className={`dot ${dotOf(c)}`} />
                              {!c.ok ? "failed" : c.unknown ? "not checked yet" : "ok"}
                            </span>
                            <small>{c.detail}</small>
                          </div>
                          <div className="acts">
                            <FixButton check={c} id={key} picked={picked} busy={fix.isPending} onPick={pick} />
                          </div>
                        </div>
                        {c.fix && picked === key ? (
                          <Confirm
                            fix={c.fix}
                            busy={fix.isPending}
                            onRun={() => c.fix && fix.mutate(c.fix)}
                            onCancel={() => pick(null)}
                          />
                        ) : null}
                      </Fragment>
                    );
                  })}
                </div>
              </details>
            );
          })
        : null}
      {d.data ? <Report text={d.data.report} /> : null}
    </>
  );
}
