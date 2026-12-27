// A Jellyfin that was cut off (a power cut, a kill) while it changed its database: at its first start, or the first one of
// a new version. Entity Framework marks such a change with a row in the table `__EFMigrationsLock`. The row stays when the
// process dies, and every later start waits for it for good, behind a page that says it is starting.
//
// Removing the row is not enough. Some changes are not made in one piece (20260113203012_ChangeOwnerIdToGuid of Jellyfin
// 12 for one), and Jellyfin then fails for good at the half that is there already. But before it changes anything it
// copies the database to `SQLiteBackups/`. So Loge puts that copy back, and Jellyfin makes the whole change again.
// Nothing is lost by it: a Jellyfin that waits for the lock never got as far as writing anything else.
//
// Also a program (`node src/jellyfin-lock.ts look FILE | restore FILE NAME`, prints JSON): Loge Server runs it in a helper
// container on Jellyfin's volume, from Loge's own image, the only one here with SQLite. It imports nothing else of Loge.
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const TABLE = "__EFMigrationsLock";
/** Below 2 GiB Jellyfin does not start at all; and it copies the database once more before it changes it. */
const SPARE = 2.5e9;
/** How long before the lock the copy may have been made: the changes before the one that was cut off took that long. */
const DAY = 86_400_000;

/** The row as Jellyfin wrote it, "2026-01-31 03:30:40.3772415+00:00"; undefined without one. */
function row(db: DatabaseSync): string | undefined {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE)) return undefined;
  return (db.prepare(`SELECT Timestamp FROM "${TABLE}"`).get() as { Timestamp: string } | undefined)?.Timestamp;
}

function read<T>(db: DatabaseSync, use: (db: DatabaseSync) => T): T {
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/** The lock in the database, whoever holds it. Changes nothing. */
export function lockIn(file: string): string | undefined {
  return existsSync(file) ? read(new DatabaseSync(file, { readOnly: true, timeout: 10_000 }), row) : undefined;
}

/** Opens a copy that nobody writes to any more, without SQLite leaving files of its own beside it. */
function untouched(path: string): DatabaseSync {
  const url = pathToFileURL(path);
  url.search = "immutable=1";
  return new DatabaseSync(url, { readOnly: true });
}

/** Jellyfin's own copies, the newest first: when each was made, by its name, and the lock that is in there. */
function copies(file: string): { path: string; made: number; lock?: string; readable: boolean }[] {
  const dir = join(dirname(file), "SQLiteBackups");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .flatMap((name) => {
      const t = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:_\d+)?_jellyfin\.db$/.exec(name);
      if (!t) return [];
      const path = join(dir, name);
      const made = Date.parse(`${t[1]}-${t[2]}-${t[3]}T${t[4]}:${t[5]}:${t[6]}Z`);
      try {
        return [{ path, made, lock: read(untouched(path), row), readable: true }];
      } catch {
        return [{ path, made, readable: false }]; // still being written, or cut off itself
      }
    })
    .sort((a, b) => b.made - a.made || b.path.localeCompare(a.path));
}

/**
 * The lock in the database if nobody holds it, told without a clock: the Jellyfin that takes the lock has made its copy
 * before that. A copy with this very lock in it was made by a later start, which found the lock there; and there is no
 * later start while the one that took it still runs.
 */
export function orphaned(file: string): string | undefined {
  const lock = lockIn(file);
  return lock !== undefined && copies(file).some((c) => c.lock === lock) ? lock : undefined;
}

function sync(path: string) {
  // a folder cannot be opened for this on Windows; NTFS keeps a journal of names itself
  if (process.platform === "win32" && statSync(path).isDirectory()) return;
  const fd = openSync(path, process.platform === "win32" ? "r+" : "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface Restored {
  /** the folder with the database as it was, next to it */
  kept: string;
  /** Jellyfin's copy that was put in its place */
  from: string;
}

/**
 * Puts Jellyfin's copy from before the change back, and keeps the database as it was in the folder `name` beside it. No
 * Jellyfin may run on this file. SQLite is asked for it alone, which it refuses while anybody else has it open.
 * Undefined without a lock. It throws when it cannot, and then the database is the one it was. At every moment there is
 * a whole `jellyfin.db`, the one or the other, also when this is cut off itself.
 */
export function restore(file: string, name: string): Restored | undefined {
  const lock = lockIn(file);
  if (lock === undefined) return undefined;
  const at = Date.parse(lock.replace(" ", "T"));
  // The start that took the lock made its copy before, and every start since has the lock in its copy. So it is the newest
  // one without it. A newer one than the lock: the clock was set back in between, and nothing tells which one is right.
  const from = copies(file).filter((c) => (c.readable ? c.lock !== lock : c.made <= at))[0];
  if (!from?.readable || from.lock !== undefined || from.made > at || at - from.made > DAY)
    throw new Error("there is no copy in SQLiteBackups that is surely from right before the change");
  const check = read(untouched(from.path), (db) => db.prepare("PRAGMA quick_check(1)").get());
  if (check?.quick_check !== "ok") throw new Error("the copy from before the change, in SQLiteBackups, is damaged");
  const dir = dirname(file);
  const was = statSync(file);
  const needs = statSync(from.path).size * 2 + SPARE;
  const disk = statfsSync(dir);
  if (disk.bavail * disk.bsize < needs)
    throw new Error(`its disk is too full: ${Math.ceil(needs / 1e9)} GB have to be free`);
  const next = `${file}.loge-next`;
  const kept = join(dir, name);
  let made = false;
  const swap = () => {
    mkdirSync(kept, { mode: 0o700 });
    made = true;
    try {
      linkSync(file, join(kept, basename(file)));
    } catch {
      copyFileSync(file, join(kept, basename(file)), constants.COPYFILE_EXCL); // a file system without links
      sync(join(kept, basename(file)));
    }
    sync(kept);
    sync(dir);
    renameSync(next, file);
  };
  const windows = process.platform === "win32";
  try {
    copyFileSync(from.path, next);
    if (!windows) {
      chmodSync(next, was.mode & 0o777);
      chownSync(next, was.uid, was.gid);
    }
    sync(next);
    read(new DatabaseSync(file, { timeout: 2000 }), (db) => {
      db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
      if (row(db) !== lock) throw new Error("its database is still in use");
      db.exec("COMMIT");
      // everything into the one file; what is left of the -wal would be played into the next one
      db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
      if (existsSync(`${file}-wal`) && statSync(`${file}-wal`).size > 0)
        throw new Error("its database is still in use");
      if (!windows) swap(); // while nobody else gets in; Windows does not replace a file that is open
    });
    if (windows) swap();
  } catch (e) {
    rmSync(next, { force: true });
    if (made && existsSync(kept)) rmSync(kept, { recursive: true, force: true });
    throw e;
  }
  try {
    sync(dir);
  } catch {} // it is done; at worst a power cut now brings the old name back
  return { kept, from: from.path };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [what, file = "", name = ""] = process.argv.slice(2);
  try {
    console.log(
      JSON.stringify(
        what === "restore" ? (restore(file, name) ?? {}) : { lock: lockIn(file), orphaned: orphaned(file) },
      ),
    );
  } catch (e) {
    console.log(JSON.stringify({ error: (e as Error).message }));
  }
}
