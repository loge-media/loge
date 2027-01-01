// Plugin jobs: periodic work the controller process does itself (e.g. keep favourites). One job at a time, never while
// an engine run is going, and only once the services the job needs exist.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.ts";
import { loadConfig } from "./config.ts";
import type { Ctx, Outcome, StepResult } from "./ctx.ts";
import { makeCtx } from "./engine.ts";
import { acquireRunLock, LockedError, type RunLock } from "./lock.ts";
import { notifyJob } from "./notify.ts";
import { jobs } from "./plugins/index.ts";
import type { Job } from "./plugins/types.ts";
import type { Store } from "./secrets.ts";

/** Where a job gets its context from: the containers, or the processes of Loge Desktop. */
type MakeCtx = (dataDir: string, config: Config, log: (m: string) => void) => Promise<Ctx>;

export interface JobState {
  at: string;
  status: StepResult["status"];
  detail?: string;
  /** failures in a row, this one included; missing after anything else (and in results of older versions) */
  failures?: number;
}

/** What `runJob` answers. `locked`: another run holds the run lock, so nothing ran and nothing was stored. */
export interface JobResult extends JobState {
  locked?: true;
}

const KEY = "jobs";

/** Every request a job makes has a timeout of its own, so a job that is still going after this long hangs. */
const TIMEOUT_MINUTES = 30;

/**
 * Jobs running in this process ("Run now" and the schedule must not run the same job twice at once). One that hangs stays
 * in here after its deadline until it really ends.
 */
const busy = new Set<string>();

export async function runJob(
  dataDir: string,
  store: Store,
  job: Job,
  log: (m: string) => void,
  ctxOf: MakeCtx = makeCtx,
): Promise<JobResult> {
  if (busy.has(job.id)) return { at: new Date().toISOString(), status: "skipped", detail: "already running" };
  busy.add(job.id);
  let hung: Promise<unknown> | undefined;
  try {
    return await runOnce(dataDir, store, job, log, ctxOf, (work) => {
      hung = work;
    });
  } finally {
    const free = () => busy.delete(job.id);
    if (hung) hung.then(free, free);
    else free();
  }
}

async function runOnce(
  dataDir: string,
  store: Store,
  job: Job,
  log: (m: string) => void,
  ctxOf: MakeCtx,
  onHang: (work: Promise<unknown>) => void,
): Promise<JobResult> {
  let lock: RunLock;
  try {
    lock = acquireRunLock(dataDir, `job ${job.id}`, log);
  } catch (e) {
    // not stored: the next tick tries again
    if (e instanceof LockedError)
      return { at: new Date().toISOString(), status: "skipped", detail: e.message, locked: true };
    throw e;
  }
  let state: JobState;
  try {
    state = await runLocked(dataDir, store, job, log, ctxOf, onHang, lock.check);
  } finally {
    lock.release();
  }
  // without the lock: a receiver that does not answer must not hold up an Apply
  await notifyJob(join(dataDir, "loge.yaml"), store, job, state);
  return state;
}

/**
 * Never rejects: a broken loge.yaml or an unreachable Docker daemon is a failed job like any other, stored so the
 * Services page shows it and the next try comes when `nextRun` says. So is a job that hangs: it cannot be
 * stopped, but it must not hold the run lock, and with it every Apply, update and other job.
 */
async function runLocked(
  dataDir: string,
  store: Store,
  job: Job,
  log: (m: string) => void,
  ctxOf: MakeCtx,
  onHang: (work: Promise<unknown>) => void,
  lockCheck: () => void = () => {},
): Promise<JobState> {
  const work = async (): Promise<Outcome> => {
    const config = loadConfig(join(dataDir, "loge.yaml"));
    const ctx = await ctxOf(dataDir, config, log);
    const missing = job.needs.filter((n) => !ctx.container(n));
    return missing.length ? { status: "skipped", detail: `missing: ${missing.join(", ")}` } : job.run(ctx);
  };
  const minutes = job.timeoutMinutes ?? TIMEOUT_MINUTES;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let state: JobState;
  try {
    const working = work();
    const deadline = new Promise<Outcome>((_, reject) => {
      timer = setTimeout(() => {
        onHang(working);
        reject(new Error(`timed out after ${minutes} min; it may still be running in the background`));
      }, minutes * 60_000);
    });
    const outcome = await Promise.race([working, deadline]);
    state = { at: new Date().toISOString(), ...outcome };
  } catch (e) {
    state = { at: new Date().toISOString(), status: "failed", detail: (e as Error).message };
  } finally {
    clearTimeout(timer);
  }
  try {
    lockCheck();
  } catch (e) {
    // another process took the lock over while this job ran (this one looked stale): its result says so
    log((e as Error).message);
    state = { at: new Date().toISOString(), status: "failed", detail: (e as Error).message };
  }
  const states = jobStates(store);
  const before = states[job.id];
  if (state.status === "failed") state.failures = (before?.status === "failed" ? (before.failures ?? 1) : 0) + 1;
  store.set(KEY, { ...states, [job.id]: state });
  return state;
}

export const jobStates = (store: Store) => store.get<Record<string, JobState>>(KEY) ?? {};

/**
 * Whether a time Loge saved lies in the future: the host's clock was ahead then and has been put right since (a restored
 * snapshot, a board without a clock of its own, NTP). A minute off is an ordinary correction.
 */
export const fromTheFuture = (at: string, now: number): boolean => Date.parse(at) - now > 60_000;

/** The first try again after a failure; each further one waits twice as long, up to the job's own interval. */
const RETRY_MINUTES = 15;

/** When a job runs next (ms since 1970): after its interval, or sooner after a failure. */
export function nextRun(job: Pick<Job, "everyMinutes">, last: JobState): number {
  const retry = last.status === "failed" ? RETRY_MINUTES * 2 ** Math.min((last.failures ?? 1) - 1, 20) : Infinity;
  return Date.parse(last.at) + Math.min(retry, job.everyMinutes) * 60_000;
}

/** One that seems to have run in the future is due at once, or it would wait for that day. */
export const due = (job: Pick<Job, "everyMinutes">, last: JobState | undefined, now: number): boolean =>
  !last || fromTheFuture(last.at, now) || !(now < nextRun(job, last));

/**
 * Check every minute which jobs are due, and right after a run: the first films are not to wait for the next minute, when
 * someone opens the player. One that was skipped as its services were missing is due then, too. Returns a stop function.
 */
export function startJobs(
  dataDir: string,
  store: Store,
  engineBusy: () => boolean,
  ctxOf: MakeCtx = makeCtx,
): () => void {
  let running = false;
  let afterRun = false;
  const tick = async () => {
    const path = join(dataDir, "loge.yaml");
    if (running || engineBusy() || !existsSync(path) || !store.get("panel.setupDone")) return;
    running = true;
    const ran = afterRun;
    afterRun = false;
    try {
      const states = jobStates(store);
      for (const job of jobs(loadConfig(path))) {
        const last = states[job.id];
        if (!due(job, last, Date.now()) && !(ran && last?.status === "skipped")) continue;
        // runJob records failures itself; one job's trouble must not hold up the others.
        const s = await runJob(dataDir, store, job, () => {}, ctxOf).catch(
          (e: Error): JobState => ({ at: new Date().toISOString(), status: "failed", detail: e.message }),
        );
        if (s.status !== "ok") console.log(`job ${job.id}: ${s.status}${s.detail ? ` (${s.detail})` : ""}`);
      }
    } catch (e) {
      console.error(`jobs: ${(e as Error).message}`);
    } finally {
      running = false;
    }
  };
  const t = setInterval(tick, 60_000);
  let wasBusy = false;
  const end = setInterval(() => {
    const busy = engineBusy();
    if (wasBusy && !busy) {
      afterRun = true;
      void tick();
    }
    wasBusy = busy;
  }, 1_000);
  t.unref();
  end.unref();
  return () => {
    clearInterval(t);
    clearInterval(end);
  };
}
