// Generated secrets live in <dataDir>/secrets (0600 files); controller state in <dataDir>/state.json.
import { randomBytes, randomInt } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeDurable } from "./fsutil.ts";

/** How long `set()` waits for another process's write of state.json before it gives up. */
const LOCK_WAIT_MS = 5_000;

/** SQLite's result codes that `withStateLock()` explains; any other is passed on with SQLite's own words. */
const SQLITE = { BUSY: 5, CANTOPEN: 14, NOTADB: 26 } as const;

export class Store {
  readonly secretsDir: string;
  private readonly statePath: string;
  private readonly lockWaitMs: number;

  readonly dataDir: string;
  private readonly readOnly: boolean;
  /** Secrets a read-only store was asked for that do not exist: made up for the caller, never written. */
  readonly missing = new Set<string>();

  /** `readOnly` (for `loge doctor`): nothing is created or written, not even the secrets folder. */
  constructor(dataDir: string, opts: { readOnly?: boolean; lockWaitMs?: number } = {}) {
    this.dataDir = dataDir;
    this.readOnly = opts.readOnly ?? false;
    this.lockWaitMs = opts.lockWaitMs ?? LOCK_WAIT_MS;
    this.secretsDir = join(dataDir, "secrets");
    if (!this.readOnly) mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    this.statePath = join(dataDir, "state.json");
  }

  /**
   * state.json is read fresh on every access: the panel and each engine run hold their own Store, and a cached copy
   * would overwrite the other's keys. The run lock (src/lock.ts) does not keep its writers apart: the panel writes its
   * own keys (release check, settings draft, setup) while `loge apply` runs in another container. So `set()` reads,
   * changes and writes while holding the lock on state.json.lock (see `withStateLock()`); a read needs no lock, the file is
   * replaced in one step.
   */
  private load(): Record<string, unknown> {
    if (!existsSync(this.statePath)) return {};
    const text = readFileSync(this.statePath, "utf8");
    try {
      return JSON.parse(text);
    } catch {
      // Not set aside on its own: without panel.setupDone and the marks of what a run already did, Loge would start over.
      // The parser's message is left out, it quotes the file, which holds logins of the services.
      throw new Error(
        `${this.statePath} cannot be read as JSON (${statSync(this.statePath).size} bytes), probably cut short by a crash or power cut. ` +
          "Restore a recent export with `loge import`, or move the file aside to start with an empty state " +
          "(the panel then asks for the setup again and the next Apply redoes its first-run steps).",
      );
    }
  }

  /**
   * Read a secret, creating it with `make` on first use. A file that exists but is empty is broken (cut short by a crash)
   * and stops here: a new value would no longer match the one the service has stored.
   */
  secret(name: string, make: () => string = () => randomBytes(16).toString("hex")): string {
    const p = join(this.secretsDir, name);
    if (existsSync(p)) {
      const v = readFileSync(p, "utf8").trim();
      if (!v)
        throw new Error(
          `${p} is empty, probably cut short by a crash or power cut. Restore it from an export (\`loge import\`), ` +
            "or delete it so the next Apply makes a new one; a service whose login or API key it held then needs that login set again.",
        );
      return v;
    }
    const v = make();
    if (this.readOnly) this.missing.add(name);
    else this.setSecret(name, v);
    return v;
  }

  hasSecret(name: string): boolean {
    return existsSync(join(this.secretsDir, name));
  }

  setSecret(name: string, value: string): void {
    this.writable();
    writeDurable(join(this.secretsDir, name), `${value}\n`, 0o600);
  }

  private writable(): void {
    if (this.readOnly) throw new Error("this store is read-only");
  }

  get<T>(key: string): T | undefined {
    return this.load()[key] as T | undefined;
  }

  set(key: string, value: unknown): void {
    this.writable();
    this.locked(() => {
      const state = this.load();
      if (value === undefined) delete state[key];
      else state[key] = value;
      writeDurable(this.statePath, `${JSON.stringify(state, null, 2)}\n`, 0o600);
    });
  }

  /** See `withStateLock()`. */
  private locked<T>(fn: () => T): T {
    return withStateLock(this.dataDir, fn, this.lockWaitMs);
  }
}

/**
 * Run `fn` while this process alone holds the lock on state.json.lock.
 *
 * The lock is SQLite's write lock on that (otherwise empty) database file: an fcntl lock on Linux and macOS,
 * LockFileEx on Windows. The kernel holds it for the process and drops it when the process ends, however it ends,
 * also with SIGKILL or a container that is stopped. So no lock is ever judged "stale" by its age and taken away:
 * a process that dies leaves nothing behind that blocks the next writer, and a live one keeps the lock however
 * slow its disk is. Containers that share /data share one kernel, so the lock holds across them.
 *
 * Synchronous like every caller expects: SQLite's busy timeout blocks while it waits. The file is never opened
 * with node:fs here: closing any other descriptor of it would drop this process's fcntl locks.
 *
 * Every writer of state.json holds it: `Store.set()`, and a restore of the settings (src/update-copy.ts) while it
 * swaps the files. Lock order: a process that also holds the run lock (src/lock.ts) takes it first and this one
 * inside; nothing takes the run lock while holding this one.
 */
export function withStateLock<T>(dataDir: string, fn: () => T, waitMs = LOCK_WAIT_MS): T {
  const statePath = join(dataDir, "state.json");
  const lockPath = `${statePath}.lock`;
  const lockError = (why: string) => new Error(`${statePath} was not changed: ${why}`);
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  const fresh = !existsSync(lockPath);
  // SQLite opens a file it may not write read-only without saying so, and then BEGIN IMMEDIATE takes no lock at all:
  // two processes would both go ahead. access() opens no descriptor (see above).
  if (!fresh)
    try {
      accessSync(lockPath, constants.W_OK);
    } catch (e) {
      throw lockError(
        `Loge may not write ${lockPath} (${(e as NodeJS.ErrnoException).code}), so it cannot keep other Loge ` +
          "processes out while it changes the file. The data folder must belong to the user Loge runs as; " +
          "`loge doctor` lists what it cannot write.",
      );
    }
  let db: InstanceType<typeof DatabaseSync> | undefined;
  try {
    db = new DatabaseSync(lockPath, { timeout: waitMs });
    if (fresh) chmodSync(lockPath, 0o600);
    // Without this SQLite makes state.json.lock-journal when the lock is taken, and a process killed while holding it
    // leaves that file behind. Nothing is ever written to the lock file, so there is nothing a journal would protect.
    // (OFF would do too, but node:sqlite opens databases in defensive mode, which refuses it.)
    db.exec("PRAGMA journal_mode = MEMORY");
    db.exec("BEGIN IMMEDIATE");
  } catch (e) {
    db?.close();
    throw lockError(lockProblem(e as Error & { errcode?: number }, lockPath, waitMs));
  }
  try {
    return fn();
  } finally {
    try {
      db.exec("ROLLBACK"); // nothing was written to the lock file; ending the transaction drops the lock
    } finally {
      db.close();
    }
  }
}

/**
 * What went wrong when taking the lock, and only advice that is safe in that case: the lock file is never to be
 * removed while a Loge process may hold it, because the next writer would then go ahead next to that process.
 */
function lockProblem(err: Error & { errcode?: number }, lockPath: string, waitMs: number): string {
  switch (err.errcode) {
    case SQLITE.BUSY:
      return (
        `another Loge process has held ${lockPath} for more than ${Math.round(waitMs / 1000)} s ` +
        "while it changes the file. Try again once that process is through."
      );
    case SQLITE.CANTOPEN:
      return (
        `${lockPath} cannot be opened or created (SQLite: ${err.message}). The data folder must exist and be ` +
        "writable for the user Loge runs as, and the lock must be a file, not a folder; `loge doctor` checks the data folder."
      );
    case SQLITE.NOTADB:
      // No SQLite connection can lock such a file, so no Loge process holds it; stopping them first still keeps the
      // file from being moved under one that is just opening it.
      return (
        `${lockPath} holds something other than Loge's lock (SQLite: ${err.message}); Loge keeps no data in it. ` +
        "Stop every Loge process that uses this data folder (the panel and any apply or job container), then move the " +
        "file aside; Loge makes a new one on the next change."
      );
    default:
      return err.errcode === undefined
        ? `${lockPath} could not be locked (${err.message}).`
        : `${lockPath} could not be locked (SQLite: ${err.message}, code ${err.errcode}).`;
  }
}

/** Read a user-provided secret file (debrid key, admin password); a missing admin password is generated. */
export function readFileSecret(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const v = readFileSync(path, "utf8").trim();
  return v || undefined;
}

export const hex = (bytes: number) => randomBytes(bytes).toString("hex");
/**
 * `len` characters, each drawn evenly from `alphabet`. `randomInt` rejects the values a plain `byte % length` would
 * favour, so no character comes up more often than another, whatever the alphabet's length.
 */
export function randomString(alphabet: string, len: number): string {
  return Array.from({ length: len }, () => alphabet[randomInt(alphabet.length)]).join("");
}

/** Readable password without ambiguous characters. */
export function password(len = 20): string {
  return randomString("abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789", len);
}
