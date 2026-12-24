// Durable file writes: the data is on disk before a rename makes it visible, and the rename itself is on disk after.
// Without the fsync a file system with delayed allocation can leave a renamed file with zero bytes after a power cut.
import { closeSync, fchmodSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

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

/**
 * Replace `path` with `data` in one step: a reader (or a crash) sees the old file or the whole new one, never a part.
 * Several processes that write the same file at once need a `tmp` each.
 */
export function writeDurable(path: string, data: Buffer | string, mode: number, tmp = `${path}.tmp`): void {
  rmSync(tmp, { force: true }); // left by a crash; `wx` would refuse it
  try {
    writeNew(tmp, data, mode);
    replace(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  syncDir(dirname(path));
}
