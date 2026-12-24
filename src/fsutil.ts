// Durable file writes: the data is on disk before a rename makes it visible, and the rename itself is on disk after.
// Without the fsync a file system with delayed allocation can leave a renamed file with zero bytes after a power cut.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** A new file with exactly `mode`, on disk before this returns. */
export function writeNew(path: string, data: Buffer | string, mode: number): void {
  const fd = openSync(path, "wx", mode);
  try {
    fchmodSync(fd, mode);
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function syncDir(path: string): void {
  try {
    const fd = openSync(path, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // not every file system lets a folder be synced; the files themselves are
  }
}

/**
 * Windows refuses a rename onto a file that somebody has open at this moment, a virus scanner or a reader of the file; such
 * a moment passes.
 */
function replace(from: string, to: string): void {
  for (let i = 0; ; i++)
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      const busy = ["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "");
      if (process.platform !== "win32" || !busy || i >= 20) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
}

/** A temp file older than this was left by a crash: no write takes that long. */
const LEFT_OVER_MS = 5 * 60_000;

/**
 * Temp files of `path` that a crashed write left behind; one that another process is writing right now stays. The fixed
 * name `<name>.tmp` of earlier versions goes at once: nothing writes it any more.
 */
function removeLeftOvers(path: string, now = Date.now()): void {
  rmSync(`${path}.tmp`, { force: true });
  const dir = dirname(path);
  const prefix = `${basename(path)}.`;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.startsWith(prefix) || !n.endsWith(".tmp")) continue;
    const p = join(dir, n);
    const at = statSync(p, { throwIfNoEntry: false })?.mtimeMs;
    if (at !== undefined && now - at > LEFT_OVER_MS) rmSync(p, { force: true });
  }
}

/**
 * Replace `path` with `data` in one step: a reader (or a crash) sees the old file or the whole new one, never a part.
 * Each write has a temp file of its own (`<name>.<pid>.<random>.tmp`), so two processes writing the same file at once
 * do not remove or refuse each other's.
 */
export function writeDurable(path: string, data: Buffer | string, mode: number): void {
  removeLeftOvers(path);
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeNew(tmp, data, mode);
    replace(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  syncDir(dirname(path));
}
