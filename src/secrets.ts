// Generated secrets live in <dataDir>/secrets (0600 files); controller state in <dataDir>/state.json.
import { randomBytes, randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeDurable } from "./fsutil.ts";

/** How long `set()` waits for another process's write of state.json before it gives up. */
const LOCK_WAIT_MS = 5_000;

/** SQLITE_BUSY: another connection holds the lock for longer than the wait. */
const SQLITE_BUSY = 5;

export class Store {
  readonly secretsDir: string;
  private readonly statePath: string;
  private readonly lockPath: string;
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
    this.lockPath = `${this.statePath}.lock`;
  }

  /**
   * state.json is read fresh on every access: the panel and each engine run hold their own Store, and a cached copy
   * would overwrite the other's keys. The run lock (src/lock.ts) does not keep its writers apart: the panel writes its
   * own keys (release check, settings draft, setup) while `loge apply` runs in another container. So `set()` reads,
   * changes and writes while holding the lock on state.json.lock (see `locked()`); a read needs no lock, the file is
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
   */
  private locked<T>(fn: () => T): T {
    const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
    const fresh = !existsSync(this.lockPath);
    let db: InstanceType<typeof DatabaseSync> | undefined;
    try {
      db = new DatabaseSync(this.lockPath, { timeout: this.lockWaitMs });
      if (fresh) chmodSync(this.lockPath, 0o600);
      // Without this SQLite makes state.json.lock-journal when the lock is taken, and a process killed while holding it
      // leaves that file behind. Nothing is ever written to the lock file, so there is nothing a journal would protect.
      // (OFF would do too, but node:sqlite opens databases in defensive mode, which refuses it.)
      db.exec("PRAGMA journal_mode = MEMORY");
      db.exec("BEGIN IMMEDIATE");
    } catch (e) {
      db?.close();
      const err = e as Error & { errcode?: number };
      if (err.errcode === SQLITE_BUSY)
        throw new Error(
          `another Loge process has been writing ${this.statePath} for more than ${Math.round(this.lockWaitMs / 1000)} s ` +
            `(it holds ${this.lockPath}), so this change was not saved. Try again.`,
        );
      throw new Error(
        `${this.lockPath} cannot be used to lock ${this.statePath} (${err.message}). ` +
          "Delete it; Loge makes a new one on the next change.",
      );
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
