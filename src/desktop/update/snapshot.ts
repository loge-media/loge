// The data folder as it was before an update, and putting it back. Loge must not run meanwhile (the caller holds its lock).
import { spawnSync } from "node:child_process";
import { constants, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, statfsSync } from "node:fs";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { clear, read, remove, write } from "./journal.ts";

/** What a version does not need back: made anew, a record of what happened, or this folder itself. */
const LEFT_OUT = new Set([
  "updates",
  "cache",
  "logs",
  "run",
  "window",
  "control",
  "instance.lock",
  "instance.lock-journal",
  "run.lock",
]);
const LIST = "entries.json";
const DONE = "restored";

/** also a link that leads nowhere */
const there = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
const entries = (dataDir: string) => readdirSync(dataDir).filter((e) => !LEFT_OUT.has(e));

export function sizeOf(path: string): number {
  const s = lstatSync(path);
  if (!s.isDirectory()) return s.size;
  let n = 0;
  for (const e of readdirSync(path)) n += sizeOf(join(path, e));
  return n;
}
export const dataSize = (dataDir: string) => entries(dataDir).reduce((n, e) => n + sizeOf(join(dataDir, e)), 0);

export function freeSpace(dir: string): number {
  const s = statfsSync(dir);
  return s.bavail * s.bsize;
}

/** Copies, or lets the disk share the blocks where it can (APFS, btrfs, XFS). Whole only once its list is written. */
export async function takeSnapshot(dataDir: string, to: string): Promise<void> {
  remove(to);
  mkdirSync(to, { recursive: true, mode: 0o700 });
  const names = entries(dataDir);
  for (const e of names)
    await cp(join(dataDir, e), join(to, e), {
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
      errorOnExist: true,
      force: false,
    });
  // on the disk before the program is replaced, or a power cut could leave neither
  if (process.platform !== "win32") spawnSync("sync", { stdio: "ignore", timeout: 60_000 });
  write(join(to, LIST), names);
}

export const complete = (snapshot: string) => existsSync(join(snapshot, LIST));

/**
 * Puts the snapshot in place of the data, by renames; what was there goes to `aside`. Cut short, it goes on where it was:
 * an entry that is no longer in the snapshot is back already.
 */
export function restoreSnapshot(dataDir: string, snapshot: string, aside: string): void {
  if (existsSync(join(aside, DONE))) {
    clear(snapshot);
    return;
  }
  const names = read<string[]>(join(snapshot, LIST));
  if (!Array.isArray(names)) throw new Error("there is no whole copy of the data from before the update");
  mkdirSync(aside, { recursive: true, mode: 0o700 });
  for (const e of new Set([...names, ...entries(dataDir)])) {
    const [now, old, away] = [join(dataDir, e), join(snapshot, e), join(aside, e)];
    const back = there(old);
    if (there(now) && (back || !names.includes(e))) {
      remove(away);
      renameSync(now, away);
    }
    if (back) renameSync(old, now);
  }
  write(join(aside, DONE), { at: new Date().toISOString() });
  clear(snapshot);
}
