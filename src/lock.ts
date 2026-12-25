// One engine run (or plugin job) at a time across processes: the panel, `loge apply` and `loge job` in other containers
// share /data. A lock file with a heartbeat; PIDs mean nothing across containers, so a lock whose beat is older than
// STALE_MS is taken over.
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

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
  constructor(holder: LockInfo | undefined) {
    super(
      `another run took over the run lock${holder ? ` (${holder.owner} on ${holder.host})` : ""}; this run stopped`,
    );
    this.holder = holder;
  }
}

const lockPath = (dataDir: string) => join(dataDir, "run.lock");

function read(path: string): { raw: string; info?: LockInfo; mtime: number } | undefined {
  try {
    const raw = readFileSync(path, "utf8");
    const mtime = statSync(path).mtimeMs;
    try {
      return { raw, info: JSON.parse(raw) as LockInfo, mtime };
    } catch {
      return { raw, mtime }; // being written right now, or garbage
    }
  } catch {
    return undefined;
  }
}

const stale = (l: { info?: LockInfo; mtime: number }, now: number) =>
  now - (l.info ? Date.parse(l.info.beat) || 0 : l.mtime) > STALE_MS;

/** The current holder, unless there is none or it is stale. */
export function lockHolder(dataDir: string, now = Date.now()): LockInfo | undefined {
  const l = read(lockPath(dataDir));
  return l && !stale(l, now) ? (l.info ?? unknownHolder(l.mtime)) : undefined;
}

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
      } finally {
        closeSync(fd);
      }
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const cur = read(path);
    if (!cur) continue; // released in between
    if (!stale(cur, now()) || attempt >= 3) throw new LockedError(cur.info ?? unknownHolder(cur.mtime));
    log(`taking over a stale run lock of ${cur.info ? `${cur.info.owner} on ${cur.info.host}` : "an unknown run"}`);
    removeStale(path, cur.raw, now());
  }

  const ours = () => read(path)?.info?.token === token;
  const timer = setInterval(() => {
    try {
      if (!ours()) {
        const now = read(path)?.info;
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
    if (!ours()) throw new LockLostError(read(path)?.info);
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
