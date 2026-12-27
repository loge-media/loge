// The lock Jellyfin puts into its own database while it changes it (Entity Framework's table `__EFMigrationsLock`): at the
// first start and after an update. It is a row, not a lock of the operating system, so a power cut or a kill at that moment
// leaves it behind, and every later Jellyfin waits for it for good, behind a page that says it is starting.
//
// Also a program (`node src/jellyfin-lock.ts look|free FILE [BEFORE]`, prints JSON): Loge Server runs it in a helper
// container on Jellyfin's volume, from Loge's own image, the only one here with SQLite. It imports nothing else of Loge.
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  rmSync,
  statfsSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const TABLE = "__EFMigrationsLock";
/** Left free beside this copy and Jellyfin's own: below 2 GiB it does not start at all. */
const SPARE = 2.5e9;

/** When the lock in this database was taken (milliseconds), or undefined without one. Reads only. */
export function lockTaken(file: string): number | undefined {
  if (!existsSync(file)) return undefined;
  const db = new DatabaseSync(file, { readOnly: true, timeout: 10_000 });
  try {
    return row(db)?.at;
  } finally {
    db.close();
  }
}

function row(db: DatabaseSync): { id: number; text: string; at: number } | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE)) return undefined;
  const r = db.prepare(`SELECT Id, Timestamp FROM "${TABLE}"`).get() as { Id: number; Timestamp: string } | undefined;
  // "2026-01-31 03:30:40.3772415+00:00"
  const at = Date.parse(String(r?.Timestamp).replace(" ", "T"));
  return r && !Number.isNaN(at) ? { id: r.Id, text: r.Timestamp, at } : undefined;
}

export interface Freed {
  /** the folder with the database as it was, next to it */
  copy: string;
  /** when the lock was taken */
  taken: string;
}

/**
 * Removes a lock taken before `before`: the last start of the only Jellyfin that uses this file. That Jellyfin must be
 * stopped. Undefined when there is no such lock. The change that was cut off was a transaction: SQLite takes it back,
 * and Jellyfin makes it again at its next start.
 *
 * First the database is copied as it lies there, with its -wal and -shm. Then it is opened for this process alone, which
 * SQLite refuses while anybody else has it open, and checked. When any of this fails, nothing is changed.
 */
export function freeLock(file: string, before: number, now = new Date()): Freed | undefined {
  const taken = lockTaken(file);
  if (taken === undefined || !(taken < before)) return undefined;
  const files = [file, `${file}-wal`, `${file}-shm`].filter((f) => existsSync(f));
  const size = files.reduce((n, f) => n + statSync(f).size, 0);
  const disk = statfsSync(dirname(file));
  const needs = 2 * size + SPARE;
  if (disk.bavail * disk.bsize < needs)
    throw new Error(`no room for a copy of its database (${Math.ceil(needs / 1e9)} GB have to be free)`);
  // the point keeps it readable: a longer name without one is taken for a key and blackened in the log (src/scrub.ts)
  const copy = join(dirname(file), `loge-copy.${now.toISOString().slice(0, 19).replace(/[-:]/g, "")}`);
  mkdirSync(copy, { mode: 0o700 });
  try {
    for (const f of files) {
      copyFileSync(f, join(copy, basename(f)));
      const fd = openSync(join(copy, basename(f)), "r+");
      fsyncSync(fd);
      closeSync(fd);
    }
    const db = new DatabaseSync(file, { timeout: 2000 });
    try {
      db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
      const lock = row(db);
      if (lock?.at !== taken) throw new Error("its database is still in use");
      const [check] = db.prepare("PRAGMA quick_check(1)").all() as { quick_check: string }[];
      if (check?.quick_check !== "ok") throw new Error(`its database is damaged: ${check?.quick_check}`);
      db.prepare(`DELETE FROM "${TABLE}" WHERE Id = ? AND Timestamp = ?`).run(lock.id, lock.text);
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  } catch (e) {
    rmSync(copy, { recursive: true, force: true });
    throw e;
  }
  return { copy, taken: new Date(taken).toISOString() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [what, file = "", before = ""] = process.argv.slice(2);
  try {
    const answer = what === "free" ? freeLock(file, Date.parse(before)) : { taken: lockTaken(file) };
    console.log(JSON.stringify(answer ?? {}));
  } catch (e) {
    console.log(JSON.stringify({ error: (e as Error).message }));
  }
}
