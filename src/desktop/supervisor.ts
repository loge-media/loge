// Runs the bundled services as child processes: start, stop, restart, restart after a crash, logs, and the clean-up of
// processes a killed Loge left behind.
import { type ChildProcess, spawn } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { http, sleep } from "../http.ts";
import { groupOf, listensOn, signal, startedAt } from "./proc.ts";

export interface ServiceSpec {
  id: string;
  command: string;
  args: string[];
  /** the whole environment of the process; nothing is inherited */
  env: Record<string, string>;
  /** more of it that follows loge.yaml, asked at every start; see outdated() */
  settings?: () => Record<string, string>;
  cwd: string;
  /** answers with a 2xx status once the service is up */
  health: string;
  /** what the answer must say; Jellyfin's start-up page also answers with 200, but "Degraded" */
  healthy?: string;
  /** what it says instead when its start has failed; any other answer means that it is still getting ready, see ready() */
  broken?: string;
  /** a SIGTERM during its start gets lost and it never ends (Jellyfin): wait until it is up before stopping it */
  stopWhenUp?: boolean;
  /** before every start: folders, configuration files */
  prepare?: () => void;
}

export type State = "running" | "starting" | "stopped" | "failed";

interface Entry {
  spec: ServiceSpec;
  child?: ChildProcess;
  /** when that process started */
  born?: string;
  /** the settings the process was started with */
  settings?: string;
  state: State;
  since: number;
  /** why it is not running */
  note?: string;
  /** since when it has said without a break that its start failed (ServiceSpec.broken), and when it did last */
  broken?: { since: number; seen: number };
  /** when it ended by itself lately */
  crashes: number[];
  retry?: NodeJS.Timeout;
  /** ended to be started again at once: "stopped" would read as if it stayed so */
  restarting?: boolean;
  /** start, stop and restart of one service run one after the other */
  queue: Promise<unknown>;
}

const STOP_MS = 20_000;
/** How long a service that is still starting gets to come up before it is stopped; Jellyfin needs about 5 s. */
const UP_MS = 15_000;
/** A service that says for this long that its start failed has given up, although its process still runs. */
const BROKEN_MS = 30_000;
/** Longer between two answers, and nobody knows what it said in the meantime. */
const BREAK_MS = 10_000;
const LOG_MAX = 10 * 1024 * 1024;
/** This many crashes within CRASH_WINDOW_MS and the service stays down until somebody restarts it. */
const CRASH_MAX = 5;
const CRASH_WINDOW_MS = 5 * 60_000;

/** "up", or what it says instead; undefined when it does not answer. */
const asked = async (spec: ServiceSpec): Promise<string | undefined> => {
  const r = await http(spec.health, { timeoutMs: 3000 }).catch(() => undefined);
  if (!r) return undefined;
  const text = r.text.trim();
  return r.status >= 200 && r.status < 300 && (!spec.healthy || text === spec.healthy) ? "up" : text;
};

export class Supervisor {
  private readonly services = new Map<string, Entry>();
  private readonly logDir: string;
  private readonly pidDir: string;
  private readonly log: (m: string) => void;
  private readonly backoffMs: number;
  private readonly brokenMs: number;
  private readonly rotation: NodeJS.Timeout;
  private closing = false;

  constructor(o: {
    logDir: string;
    pidDir: string;
    log?: (m: string) => void;
    backoffMs?: number;
    brokenMs?: number;
  }) {
    this.logDir = o.logDir;
    this.pidDir = o.pidDir;
    this.log = o.log ?? (() => {});
    this.backoffMs = o.backoffMs ?? 1000;
    this.brokenMs = o.brokenMs ?? BROKEN_MS;
    for (const d of [o.logDir, o.pidDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
    this.rotation = setInterval(() => this.rotate(), 10 * 60_000);
    this.rotation.unref();
  }

  add(spec: ServiceSpec): void {
    this.services.set(spec.id, { spec, state: "stopped", since: Date.now(), crashes: [], queue: Promise.resolve() });
  }

  private entry(id: string): Entry {
    const e = this.services.get(id);
    if (!e) throw new Error(`no service ${id}`);
    return e;
  }

  private exclusive<T>(e: Entry, fn: () => Promise<T>): Promise<T> {
    const next = e.queue.then(fn, fn);
    e.queue = next.catch(() => {});
    return next;
  }

  /**
   * End services of an earlier Loge that was killed before it could stop them; they would hold the ports and databases.
   * With everything they had started (ffmpeg), also when the service itself is gone already. The pid and start time in the
   * note make sure that it is them.
   */
  async reap(): Promise<number> {
    let n = 0;
    for (const f of readdirSync(this.pidDir).filter((x) => x.endsWith(".pid"))) {
      const [id = "", started = ""] = readFileSync(join(this.pidDir, f), "utf8").trim().split(" ");
      const pid = Number(id);
      const left = () => (pid > 1 && started ? groupOf(pid, started).length > 0 : false);
      if (left()) {
        n++;
        this.log(`ending ${f.slice(0, -4)} (pid ${pid}), left behind by an earlier run`);
        signal(pid, started, "SIGTERM");
        for (let i = 0; i < 100 && left(); i++) await sleep(100);
        if (left()) signal(pid, started, "SIGKILL");
        for (let i = 0; i < 20 && left(); i++) await sleep(100);
        // the note stays for the next try; a second one next to it would work in the same database
        if (left()) throw new Error(`${f.slice(0, -4)} (pid ${pid}) of an earlier run cannot be ended`);
      }
      rmSync(join(this.pidDir, f), { force: true });
    }
    return n;
  }

  start(id: string): Promise<void> {
    const e = this.entry(id);
    return this.exclusive(e, async () => {
      if (e.child) return;
      e.crashes = [];
      this.launch(e);
    });
  }

  private launch(e: Entry): void {
    clearTimeout(e.retry);
    if (this.closing) return;
    const { spec } = e;
    e.state = "starting";
    e.since = Date.now();
    e.note = undefined;
    e.broken = undefined;
    let out: number | undefined;
    try {
      const settings = spec.settings?.() ?? {};
      e.settings = JSON.stringify(settings);
      spec.prepare?.();
      this.rotateOne(spec.id);
      out = openSync(this.logPath(spec.id), "a", 0o600);
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: { ...spec.env, ...settings },
        stdio: ["ignore", out, out],
        // a process group to signal; on Windows a console of its own, which nobody sees, for the same purpose
        detached: process.platform !== "win32",
        windowsHide: true,
      });
      e.child = child;
      e.born = child.pid ? startedAt(child.pid) : undefined;
      child.once("error", (err) => this.ended(e, child, err.message));
      child.once("exit", (code, sig) => this.ended(e, child, sig ? `ended by ${sig}` : `exit code ${code}`));
      if (child.pid) {
        writeFileSync(join(this.pidDir, `${spec.id}.pid`), `${child.pid} ${e.born ?? ""}\n`, {
          mode: 0o600,
        });
        this.log(`${spec.id}: started (pid ${child.pid})`);
        // turns "starting" into "running", also after a crash, when nobody else waits for it
        void this.ready(spec.id).catch(() => {});
      }
    } catch (err) {
      e.state = "failed";
      e.note = (err as Error).message;
      this.log(`${spec.id}: ${e.note}`);
    } finally {
      if (out !== undefined) closeSync(out);
    }
  }

  private ended(e: Entry, child: ChildProcess, why: string): void {
    if (e.child !== child) return;
    e.child = undefined;
    // what it had started (ffmpeg) must not outlive it
    if (child.pid) signal(child.pid, e.born, "SIGKILL");
    rmSync(join(this.pidDir, `${e.spec.id}.pid`), { force: true });
    const now = Date.now();
    e.since = now;
    if (e.state === "stopped" || this.closing) {
      e.state = "stopped";
      return;
    }
    // it had given up (judge), and ends now that its log could be read: a new start would only fail again
    if (e.state === "failed") return;
    e.crashes = [...e.crashes.filter((t) => now - t < CRASH_WINDOW_MS), now];
    e.note = why;
    if (e.crashes.length >= CRASH_MAX) {
      e.state = "failed";
      this.log(`${e.spec.id}: ${why}; ended ${CRASH_MAX} times in a row, not started again`);
      return;
    }
    const wait = this.backoffMs * 2 ** (e.crashes.length - 1);
    e.state = "starting";
    this.log(`${e.spec.id}: ${why}; starting it again in ${wait} ms`);
    e.retry = setTimeout(() => {
      // a stop or start that came in between has decided otherwise
      void this.exclusive(e, async () => {
        if (!e.child && e.state === "starting") this.launch(e);
      });
    }, wait);
  }

  stop(id: string): Promise<void> {
    const e = this.entry(id);
    return this.exclusive(e, () => this.halt(e));
  }

  private async halt(e: Entry): Promise<void> {
    clearTimeout(e.retry);
    const early = e.state === "starting";
    e.state = "stopped";
    e.note = undefined;
    const child = e.child;
    if (!child?.pid) return;
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const { pid } = child;
    if (early && e.spec.stopWhenUp)
      for (const end = Date.now() + UP_MS; Date.now() < end && e.child === child && (await asked(e.spec)) !== "up"; )
        await sleep(200);
    // it ended while we waited: its number may be another process's by now
    if (e.child !== child) {
      await gone;
      this.log(`${e.spec.id}: stopped`);
      return;
    }
    signal(pid, e.born, "SIGTERM");
    const kill = setTimeout(() => {
      this.log(`${e.spec.id}: did not stop within ${STOP_MS / 1000} s, killed`);
      signal(pid, e.born, "SIGKILL");
    }, STOP_MS);
    await gone;
    clearTimeout(kill);
    this.log(`${e.spec.id}: stopped`);
  }

  restart(id: string): Promise<void> {
    const e = this.entry(id);
    return this.exclusive(e, async () => {
      e.restarting = true;
      try {
        await this.halt(e);
        e.crashes = [];
        this.launch(e);
      } finally {
        e.restarting = false;
      }
    });
  }

  async stopAll(): Promise<void> {
    this.closing = true;
    clearInterval(this.rotation);
    await Promise.all([...this.services.keys()].map((id) => this.stop(id)));
  }

  has(id: string): boolean {
    return this.services.has(id);
  }

  /** Whether it runs with settings that have changed since. */
  outdated(id: string): boolean {
    const e = this.entry(id);
    return !!e.child && !!e.spec.settings && JSON.stringify(e.spec.settings()) !== e.settings;
  }

  pid(id: string): number | undefined {
    return this.services.get(id)?.child?.pid;
  }

  status(id: string): { state: State; since: number; note?: string } {
    const { state, since, note, restarting } = this.entry(id);
    return { state: restarting && !this.closing ? "starting" : state, since, ...(note ? { note } : {}) };
  }

  /**
   * "failed" once the service has said for a while, without a break, that its start failed. Jellyfin stays there for ten
   * minutes to show its log, and cannot recover; while it converts its database it says something else.
   */
  private judge(e: Entry, pid: number | undefined, says: string | undefined): void {
    if (e.state !== "starting" || !pid || pid !== e.child?.pid || !says || says !== e.spec.broken) {
      e.broken = undefined;
      return;
    }
    const now = Date.now();
    const gap = Math.min(BREAK_MS, this.brokenMs);
    e.broken = { since: e.broken && now - e.broken.seen < gap ? e.broken.since : now, seen: now };
    if (now - e.broken.since < this.brokenMs || !listensOn(pid, Number(new URL(e.spec.health).port))) return;
    e.state = "failed";
    e.note = "its start failed";
    this.log(`${e.spec.id}: says that its start failed; not waited for any longer`);
  }

  /**
   * Wait until the service answers on its health address; fails at once when it was stopped or gave up. One that says it
   * is busy is slow, not stuck: with `patientMs` it gets that long in all, and `timeoutMs` counts from the last time it
   * said so. `busy` is called once, when that takes longer than `timeoutMs`.
   */
  async ready(id: string, timeoutMs = 120_000, o: { patientMs?: number; busy?: () => void } = {}): Promise<void> {
    const e = this.entry(id);
    const since = Date.now();
    const last = since + Math.max(timeoutMs, o.patientMs ?? 0);
    let end = since + timeoutMs;
    let told = false;
    let says: string | undefined;
    const busy = () => !!says && says !== "up" && !!e.spec.healthy && says !== e.spec.broken;
    while (Date.now() < end) {
      const pid = e.child?.pid;
      says = pid ? await asked(e.spec) : undefined;
      // it is this process that answers: another program may have taken the port, and would be sent Loge's passwords
      if (says === "up" && pid && pid === e.child?.pid && listensOn(pid, Number(new URL(e.spec.health).port))) {
        // "failed" with its process still there: it has come up after all (judge)
        if (e.state === "starting" || e.state === "failed") {
          e.state = "running";
          e.note = e.broken = undefined;
        }
        return;
      }
      this.judge(e, pid, says);
      if (e.state === "failed" || (e.state === "stopped" && !e.child))
        throw new Error(`${id} is not running${e.note ? ` (${e.note})` : ""}; its log: ${this.logPath(id)}`);
      if (busy()) {
        const now = Date.now();
        end = Math.min(last, Math.max(end, now + timeoutMs));
        if (!told && now - since > timeoutMs) {
          told = true;
          o.busy?.();
        }
      }
      await sleep(250);
    }
    const waited = Math.round((Date.now() - since) / 1000);
    const why = busy() ? `was still starting after ${waited} s` : `did not come up within ${waited} s`;
    throw new Error(`${id} ${why}; its log: ${this.logPath(id)}`);
  }

  private logPath(id: string): string {
    return join(this.logDir, `${id}.log`);
  }

  logs(id: string, tail: number): string {
    this.entry(id);
    let fd: number;
    try {
      fd = openSync(this.logPath(id), "r");
    } catch {
      return "";
    }
    try {
      const size = statSync(this.logPath(id)).size;
      const n = Math.min(size, 1024 * 1024);
      const buf = Buffer.alloc(n);
      readSync(fd, buf, 0, n, size - n);
      const lines = buf.toString("utf8").trimEnd().split("\n");
      if (n < size) lines.shift(); // cut in the middle, maybe of a key that would not be recognised any more
      return lines.slice(-tail).join("\n");
    } finally {
      closeSync(fd);
    }
  }

  /** The processes append to their log file, so it can be emptied in place while they run. */
  private rotateOne(id: string): void {
    const p = this.logPath(id);
    try {
      if (statSync(p).size < LOG_MAX) return;
      copyFileSync(p, `${p}.1`);
      truncateSync(p);
    } catch {
      // no log yet, or a full disk: the service matters more
    }
  }

  private rotate(): void {
    for (const id of this.services.keys()) this.rotateOne(id);
  }
}
