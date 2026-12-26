// One engine run (or plugin job) at a time across processes: the panel, `loge apply` and `loge job` in other containers
// share /data. A lock file with a heartbeat; PIDs mean nothing across containers, so a lock whose beat is older than
// STALE_MS is taken over.
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { StepResult } from "./ctx.ts";

export const BEAT_MS = 15_000;
export const STALE_MS = 60_000;

export interface LockInfo {
  owner: string;
  host: string;
  pid: number;
  since: string;
  beat: string;
  token: string;
}

export class LockedError extends Error {
  readonly holder: LockInfo;
  constructor(holder: LockInfo) {
    const t = new Date(holder.since);
    const hhmm = Number.isNaN(t.getTime())
      ? "?"
      : `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
    super(`${holder.owner} is running since ${hhmm}`);
    this.holder = holder;
  }
}

/** This run's lock was taken over by another process (it looked stale: a paused container, a clock step, a long block). */
export class LockLostError extends Error {
  readonly holder: LockInfo | undefined;
  /** What the run had done before it stopped; reconcile and wire add theirs, so the result still shows it. */
  readonly done: StepResult[] = [];
  constructor(holder: LockInfo | undefined) {
    super(
      `another run took over the run lock${holder ? ` (${holder.owner} on ${holder.host})` : ""}; this run stopped`,
    );
    this.holder = holder;
  }
}

const lockPath = (dataDir: string) => join(dataDir, "run.lock");

type LockFile = { raw: string; info?: LockInfo; mtime: number };

/** The lock file, undefined when there is none, or why it cannot be read (EACCES after a copy by hand, EIO on a NAS). */
function look(path: string): LockFile | { unreadable: string } | undefined {
  try {
    const raw = readFileSync(path, "utf8");
    const mtime = statSync(path).mtimeMs;
    try {
      return { raw, info: JSON.parse(raw) as LockInfo, mtime };
    } catch {
      return { raw, mtime }; // being written right now, or garbage
    }
  } catch (e) {
    const { code, message } = e as NodeJS.ErrnoException;
    return code === "ENOENT" ? undefined : { unreadable: code ?? message };
  }
}

/** The lock file when there is one that can be read. */
function read(path: string): LockFile | undefined {
  const l = look(path);
  return l && "raw" in l ? l : undefined;
}

const stale = (l: { info?: LockInfo; mtime: number }, now: number) =>
  now - (l.info ? Date.parse(l.info.beat) || 0 : l.mtime) > STALE_MS;

/** The current holder, unless there is none or it is stale. Says nothing about a file it cannot read: `lockProblem`. */
export function lockHolder(dataDir: string, now = Date.now()): LockInfo | undefined {
  const l = read(lockPath(dataDir));
  return l && !stale(l, now) ? (l.info ?? unknownHolder(l.mtime)) : undefined;
}

/** Why no run can start, and the way out, when the lock file is there but cannot be read; nobody knows who holds it. */
export function lockProblem(dataDir: string): string | undefined {
  const path = lockPath(dataDir);
  const l = look(path);
  return l && "unreadable" in l ? unreadable(path, l.unreadable) : undefined;
}

const unreadable = (path: string, why: string) =>
  `cannot read the run lock ${path} (${why}): give it to the user Loge runs as, or remove it while no Apply, job, update or import is going`;

const unknownHolder = (mtime: number): LockInfo => {
  const t = new Date(mtime).toISOString();
  return { owner: "another run", host: "?", pid: 0, since: t, beat: t, token: "" };
};

export interface RunLock {
  release(): void;
  /** Throws LockLostError when another process took the lock over (this one was suspended for longer than STALE_MS). */
  check(): void;
}

/** Remove a stale lock, but only the one we saw (another process may have taken it over meanwhile). */
function removeStale(path: string, seen: string, now: number): void {
  const guard = `${path}.takeover`;
  try {
    closeSync(openSync(guard, "wx"));
  } catch {
    // someone else is taking it over; a guard left by a process that died here goes after 10 s
    if (now - (read(guard)?.mtime ?? now) > 10_000) unlinkSync(guard);
    return;
  }
  try {
    const cur = read(path);
    if (cur && cur.raw === seen && stale(cur, now)) unlinkSync(path);
  } finally {
    unlinkSync(guard);
  }
}

/**
 * Take the run lock for `owner` (e.g. "panel apply", "cli apply", "job favourites"), or throw LockedError.
 * The holder beats every BEAT_MS; `release()` removes the file only while it is still ours.
 */
export function acquireRunLock(
  dataDir: string,
  owner: string,
  log: (m: string) => void = () => {},
  now: () => number = Date.now,
): RunLock {
  const path = lockPath(dataDir);
  const token = randomUUID();
  const since = new Date(now()).toISOString();
  const info = (): LockInfo => ({
    owner,
    host: hostname(),
    pid: process.pid,
    since,
    beat: new Date(now()).toISOString(),
    token,
  });
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(info()));
      } catch (e) {
        rmSync(path, { force: true }); // a full disk: an empty lock would keep every run out until it is stale
        throw e;
      } finally {
        closeSync(fd);
      }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const cur = read(path);
    if (!cur) {
      // released in between; a file that exists but cannot be read must not keep this loop going for ever
      if (attempt >= 3) throw new Error(lockProblem(dataDir) ?? unreadable(path, "it keeps changing"));
      continue;
    }
    if (!stale(cur, now()) || attempt >= 3) throw new LockedError(cur.info ?? unknownHolder(cur.mtime));
    log(`taking over a stale run lock of ${cur.info ? `${cur.info.owner} on ${cur.info.host}` : "an unknown run"}`);
    removeStale(path, cur.raw, now());
  }

  /**
   * Whose the lock is now. Lost only when the file is gone or holds another token (also one being written: this run
   * always replaces it whole). A file that cannot be read right now (EIO, EACCES, ESTALE on a NAS) says nothing.
   */
  const whose = (): { ours: true } | { ours: false; holder?: LockInfo } | { unreadable: string } => {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ours: false };
      return { unreadable: (e as Error).message };
    }
    let holder: LockInfo | undefined;
    try {
      holder = JSON.parse(raw) as LockInfo;
    } catch {}
    return holder?.token === token ? { ours: true } : { ours: false, holder };
  };
  const ours = () => {
    const w = whose();
    return "ours" in w && w.ours;
  };
  const timer = setInterval(() => {
    try {
      const w = whose();
      // not written this time (it could overwrite a takeover we cannot see); the next beat tries again
      if ("unreadable" in w) return log(`run lock: cannot read it (${w.unreadable}); trying again at the next beat`);
      if (!w.ours) {
        const now = w.holder;
        log(
          `run lock taken over by ${now ? `${now.owner} on ${now.host}` : "another run"}; this run stops at the next step`,
        );
        return clearInterval(timer);
      }
      const tmp = `${path}.${token}`;
      writeFileSync(tmp, JSON.stringify(info()), { mode: 0o600 });
      renameSync(tmp, path);
    } catch (e) {
      log(`run lock: ${(e as Error).message}`);
    }
  }, BEAT_MS);
  timer.unref();
  const release = () => {
    clearInterval(timer);
    held.delete(release);
    try {
      if (ours()) unlinkSync(path);
    } catch {}
  };
  held.add(release);
  const check = () => {
    const w = whose();
    if ("unreadable" in w) return log(`run lock: cannot read it (${w.unreadable}); going on`);
    if (!w.ours) throw new LockLostError(w.holder);
  };
  return { release, check };
}

/**
 * Remove a lock whose holder is known to be dead (its container was stopped or is gone), without the minute until it
 * counts as stale. Only a lock of one of these owners.
 */
export function dropDeadLock(dataDir: string, owners: readonly string[]): void {
  const path = lockPath(dataDir);
  const owner = read(path)?.info?.owner;
  if (owner && owners.includes(owner)) rmSync(path, { force: true });
}

/**
 * Locks of this process; `docker stop` and Ctrl-C end it through process.exit (src/signals.ts, and the panel's own
 * handler), which leaves none behind.
 */
const held = new Set<() => void>();

/** Whether this process holds the run lock right now. */
export const holdsRunLock = (): boolean => held.size > 0;
process.on("exit", () => {
  for (const r of [...held]) r();
});
