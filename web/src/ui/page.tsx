// What every wizard/settings page gets: its heading, the config, whether this is the first run, and what to do after
// saving.
import { useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { adoptQuery, configQuery } from "../lib/api.ts";
import { desktop } from "../lib/edition.ts";
import { isSetting, nextStep, type Seen, type StepPath, showsAdopt, stepOf, stepsFor } from "../lib/steps.ts";
import { usePlace, useTitle } from "./shell.tsx";

/** What the wizard has found out that changes its steps: whether this host runs media containers already. */
export function useSeen(): Seen {
  const { data: cfg } = useSuspenseQuery(configQuery);
  const scan = useQuery({ ...adoptQuery, enabled: !cfg.setupDone && !desktop });
  // after a failed scan the query keeps an older answer: that one no longer counts
  return { adopt: showsAdopt(scan.isError ? undefined : scan.data) };
}

/**
 * The top of every page: where you are (the wizard's step, "Settings", this server), the title and a sentence. `part`
 * names what the page shows when one path has several views.
 */
export function PageHead(p: { title: string; part?: string; children?: ReactNode }) {
  const { data: cfg } = useSuspenseQuery(configQuery);
  const path = useLocation({ select: (l) => l.pathname });
  const steps = stepsFor(cfg.config, useSeen());
  const step = cfg.setupDone ? -1 : steps.findIndex((s) => s.to === stepOf(path));
  useTitle(p.title);
  const heading = usePlace(`${path} ${p.part ?? ""}`);
  return (
    <div className="head">
      <p className="eyebrow">
        {step >= 0
          ? `Setup, step ${step + 1} of ${steps.length}`
          : isSetting(path)
            ? "Settings"
            : desktop
              ? "This computer"
              : "This server"}
      </p>
      <h1 ref={heading} tabIndex={-1}>
        {p.title}
      </h1>
      {p.children ? <p className="lead">{p.children}</p> : null}
    </div>
  );
}

/** After saving a page outside the wizard: nothing has changed on the server yet, Apply does that. */
export function Saved(p: { show: boolean; children?: ReactNode }) {
  // the status is there before its text: screen readers say what changes in one, not always what comes with it
  return (
    <div role="status">
      {p.show ? (
        <div className="notice ok between">
          <span>{p.children ?? "Saved. Apply to bring the services in line."}</span>
          <Link to="/apply" className="button" id="to-apply">
            Go to Apply
          </Link>
        </div>
      ) : null}
    </div>
  );
}

export function usePage(step: StepPath) {
  const { data: cfg } = useSuspenseQuery(configQuery);
  const qc = useQueryClient();
  const nav = useNavigate();
  const [saved, setSaved] = useState(false);
  const wizard = !cfg.setupDone;
  const seen = useSeen();
  return {
    cfg,
    wizard,
    saved,
    saveLabel: wizard ? "Continue" : "Save",
    next: nextStep(step, cfg.config, seen),
    /** a section the user saved before (until then the wizard may suggest a value of its own) */
    chose: (section: string) => cfg.touched.includes(section),
    /** after a successful save: next wizard step (from the saved config: "What for" changes the steps), or a notice */
    async onSaved() {
      await qc.invalidateQueries({ queryKey: ["config"] });
      const scan = qc.getQueryState(adoptQuery.queryKey);
      const latest = { adopt: showsAdopt(scan?.status === "error" ? undefined : scan?.data) };
      // the scan's suggestions follow the config (what Loge is for); ask again before Existing stack uses them
      void qc.invalidateQueries({ queryKey: adoptQuery.queryKey, refetchType: "none" });
      if (wizard) await nav({ to: nextStep(step, (await qc.fetchQuery(configQuery)).config, latest) });
      else {
        setSaved(true);
        scrollTo(0, 0);
      }
    },
  };
}
