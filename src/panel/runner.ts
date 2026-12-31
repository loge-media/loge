// One engine run at a time. Log lines and the final summary go to every subscriber (SSE) and stay for late ones.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { StepResult } from "../ctx.ts";
import type { Progress, Tell } from "../progress.ts";
import { logCleaner } from "../scrub.ts";
import { Store } from "../secrets.ts";
import { type RunLogWriter, startRunLog } from "./runLogs.ts";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  /** setup may be finished although this one failed, once the user says so */
  optional?: true;
}

export interface RunSummary {
  /** the id `start` gave the run; missing in command-line runs and in summaries saved by older versions */
  id?: string;
  kind: string;
  at: string;
  seconds: number;
  failed: number;
  changed: number;
  results: StepResult[];
  checks?: Check[];
  /** who ran it; missing on runs recorded before 0.2.2, which were all panel runs */
  source?: "panel" | "cli";
  /**
   * the panel's configuration revision (`configRev`) the services follow since this run: the one it read, OTHER_FILE when
   * it read none of the panel's; missing when unknown, and in summaries saved by older versions
   */
  rev?: number;
  /** the run's log in <dataDir>/logs, see runLogs.ts; missing for command-line runs and older ones */
  log?: string;
}

/** Set while a panel run goes; still there after a restart means that run was cut off. */
const CURRENT = "panel.currentRun";
const LAST = "panel.lastRun";
/** The last Apply on its own: a final test after it must not make the wizard apply the same settings again. */
const LAST_APPLY = "panel.lastApply";

/** Goes up with every saved change (sections or secrets): tells which saved settings a run has applied. */
export const configRev = (store: Store): number => store.get<number>("panel.rev") ?? 0;

/**
 * The same for a run that reads loge.yaml itself. Ask before reading the file: a save in between then counts as not
 * applied yet, instead of the other way round. Undefined when state.json cannot be read, which must not stop the run.
 */
export function revBeforeReading(dataDir: string): number | undefined {
  try {
    return configRev(new Store(dataDir));
  } catch {
    return undefined;
  }
}

/** No revision of the panel's: the services follow `loge apply --config <another file>`. */
const OTHER_FILE = -1;

/**
 * The revision `loge apply` is about to read from `path`; undefined as above, when the panel has no loge.yaml, and with
 * `--skip-wire`: that applies no settings, only the containers follow.
 */
export function cliRev(dataDir: string, path: string, skipWire: boolean): number | undefined {
  try {
    if (realpathSync(path) !== realpathSync(join(dataDir, "loge.yaml"))) return OTHER_FILE;
  } catch {
    return undefined;
  }
  return skipWire ? undefined : revBeforeReading(dataDir);
}

/** The run the services follow: the last one, whatever its kind, that knows its configuration; else the last Apply. */
const followed = (last: RunSummary | undefined, apply: RunSummary | undefined) =>
  last?.rev !== undefined ? last : apply;

/** What a run saw in `key` when it started: compared at its end (see setLast). */
const mark = (store: Store, key: string): string => {
  const s = store.get<RunSummary>(key);
  return s ? `${s.id ?? ""}@${s.at}` : "";
};
export const seenAtStart = (store: Store) => ({ last: mark(store, LAST), apply: mark(store, LAST_APPLY) });

/** The run stopped because another run took its lock over (src/engine.ts); one that never got the lock does not. */
const lostItsLock = (s: RunSummary) =>
  s.results.some((r) => r.service === "loge" && r.step === "lock" && r.status === "failed");

/**
 * Both copies in one write: a restart, or a rollback that waits to restore the settings, does not get in between.
 * `seen`: what the run saw when it started. A run that lost its lock does not overwrite a result saved since then: that
 * is the run that took the lock over, and it describes the stack as it is now. Any other run's result is saved as ever
 * (a `loge apply` may end while a final test probes playback, after the test gave its lock back).
 */
function setLast(store: Store, s: RunSummary, seen?: ReturnType<typeof seenAtStart>) {
  const keep = (key: string, saw: string) => seen !== undefined && lostItsLock(s) && mark(store, key) !== saw;
  store.setAll({
    ...(s.kind === "apply" && !keep(LAST_APPLY, seen?.apply ?? "") ? { [LAST_APPLY]: s } : {}),
    ...(keep(LAST, seen?.last ?? "") ? {} : { [LAST]: s }),
  });
}

/** At panel start: a run that a restart cut off becomes a failed last run, so no older green result stays on show. */
export function recoverInterruptedRun(store: Store): boolean {
  const cur = store.get<{ id?: string; kind: string; at: string; rev?: number; log?: string }>(CURRENT);
  if (!cur) return false;
  // the run ended and its result is saved; only the marker was left behind
  const last = store.get<RunSummary>(LAST);
  if (cur.id && last?.id === cur.id) {
    if (last.kind === "apply" && store.get<RunSummary>(LAST_APPLY)?.id !== cur.id) store.set(LAST_APPLY, last);
    store.set(CURRENT, undefined);
    return false;
  }
  const t = Date.parse(cur.at);
  const when = Number.isNaN(t) ? cur.at : `${new Date(t).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  setLast(store, {
    id: cur.id,
    kind: cur.kind,
    at: cur.at,
    ...(cur.rev !== undefined ? { rev: cur.rev } : {}),
    ...(cur.log ? { log: cur.log } : {}),
    seconds: 0,
    failed: 1,
    changed: 0,
    source: "panel",
    results: [
      {
        service: "loge",
        step: cur.kind,
        status: "failed",
        detail: `Loge was restarted while this run was going (started ${when}). Run ${cur.kind === "test" ? "Test" : "Apply"} again.`,
      },
    ],
  } satisfies RunSummary);
  store.set(CURRENT, undefined);
  return true;
}

/**
 * `loge apply` from the command line: its result becomes the last run the panel and `loge doctor` show. Without a `rev`
 * in `r` (see cliRev) the services stay at the revision they had.
 */
export function recordCliRun(
  store: Store,
  r: Omit<RunSummary, "id" | "kind" | "at" | "source">,
  at = new Date(),
  /** seenAtStart() before the run: a result another run saved meanwhile stays */
  seen?: ReturnType<typeof seenAtStart>,
): void {
  const rev = r.rev ?? followed(store.get<RunSummary>(LAST), store.get<RunSummary>(LAST_APPLY))?.rev;
  setLast(
    store,
    { ...r, kind: "apply", source: "cli", at: at.toISOString(), ...(rev !== undefined ? { rev } : {}) },
    seen,
  );
}

type Event =
  | { event: "log"; data: string }
  | { event: "progress"; data: Progress }
  | { event: "done"; data: RunSummary | null };
type Sub = (e: Event) => void;

export class Runner {
  private lines: string[] = [];
  private subs = new Set<Sub>();
  kind: string | undefined;
  /** the run in progress */
  id: string | undefined;
  /** what it is doing now */
  private now: Progress | undefined;
  private readonly store: Store;
  private readonly clean: (text: string) => string;
  /** results state.json did not take (a full disk): shown from here until a newer one is saved */
  private readonly unsaved = new Map<string, RunSummary>();
  constructor(store: Store) {
    this.store = store;
    this.clean = logCleaner(store.dataDir);
  }

  get running(): boolean {
    return this.kind !== undefined;
  }

  last(): RunSummary | undefined {
    return this.read(LAST);
  }

  /** The last Apply, also when a final test came after it. */
  lastApply(): RunSummary | undefined {
    return this.read(LAST_APPLY);
  }

  /** The run whose configuration the services follow: an Apply, a final test, or the run after an update or rollback. */
  followed(): RunSummary | undefined {
    return followed(this.last(), this.lastApply());
  }

  private read(key: string): RunSummary | undefined {
    const kept = this.unsaved.get(key);
    if (!kept) return this.store.get<RunSummary>(key);
    try {
      const saved = this.store.get<RunSummary>(key);
      return saved && saved.at > kept.at ? saved : kept;
    } catch {
      return kept;
    }
  }

  /** A state.json that cannot be written must not stop a run, nor keep its slot taken for good. */
  private save(what: string, write: () => void): boolean {
    try {
      write();
      return true;
    } catch (e) {
      console.error(`${what} not saved: ${(e as Error).message}`);
      return false;
    }
  }

  /** Start `job` unless a run is in progress; returns the run's id at once. `rev`: the configuration it applies. */
  start(
    kind: string,
    job: (
      log: (m: string) => void,
      progress: Tell,
    ) => Promise<Omit<RunSummary, "id" | "kind" | "at" | "source" | "rev">>,
    rev?: number,
  ): string {
    if (this.running) throw new Error(`a ${this.kind} run is in progress`);
    const id = randomUUID();
    this.kind = kind;
    this.id = id;
    this.lines = [];
    this.now = undefined;
    const t0 = Date.now();
    let seen: ReturnType<typeof seenAtStart> | undefined;
    try {
      seen = seenAtStart(this.store);
    } catch {} // an unreadable state.json: the result is saved as before
    const at = new Date(t0).toISOString();
    const file: RunLogWriter | undefined = startRunLog(this.store.dataDir, kind, at);
    const kept = file ? { log: file.name } : {};
    const log = (m: string) => {
      const line = `[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${this.clean(m)}`;
      file?.write(line);
      this.lines.push(line);
      if (this.lines.length > 2000) this.lines.splice(0, 500);
      for (const s of this.subs) s({ event: "log", data: line });
    };
    this.save("start of the run", () =>
      this.store.set(CURRENT, { id, kind, at, ...(rev !== undefined ? { rev } : {}), ...kept }),
    );
    log(`${kind} started`);
    const progress: Tell = (p) => {
      this.now = p;
      for (const s of this.subs) s({ event: "progress", data: p });
    };
    job(log, progress)
      .catch(
        (e: unknown): Omit<RunSummary, "id" | "kind" | "at" | "source" | "rev"> => ({
          seconds: (Date.now() - t0) / 1000,
          failed: 1,
          changed: 0,
          results: [{ service: "loge", step: kind, status: "failed", detail: (e as Error).message }],
        }),
      )
      .then((r) => {
        for (const x of r.results)
          if (x.status === "failed") log(`FAILED: ${x.service} / ${x.step}${x.detail ? `: ${x.detail}` : ""}`);
        file?.close();
        const summary: RunSummary = {
          ...r,
          id,
          kind,
          source: "panel",
          at: new Date().toISOString(),
          ...(rev !== undefined ? { rev } : {}),
          ...kept,
        };
        if (this.save("run summary", () => setLast(this.store, summary, seen))) {
          this.unsaved.delete(LAST);
          if (kind === "apply") this.unsaved.delete(LAST_APPLY);
          this.save("end of the run", () => this.store.set(CURRENT, undefined));
        } else for (const key of kind === "apply" ? [LAST, LAST_APPLY] : [LAST]) this.unsaved.set(key, summary);
        this.kind = undefined;
        this.id = undefined;
        for (const s of this.subs) s({ event: "done", data: summary });
        this.subs.clear();
      });
    return id;
  }

  /** Replays the lines so far, then follows; `done` comes at once when nothing runs. */
  subscribe(sub: Sub): () => void {
    for (const l of this.lines) sub({ event: "log", data: l });
    if (!this.running) {
      sub({ event: "done", data: this.last() ?? null });
      return () => {};
    }
    if (this.now) sub({ event: "progress", data: this.now });
    this.subs.add(sub);
    return () => this.subs.delete(sub);
  }
}
