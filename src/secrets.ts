// Generated secrets live in <dataDir>/secrets (0600 files); controller state in <dataDir>/state.json.
import { randomBytes, randomInt } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeDurable } from "./fsutil.ts";

/** How long `set()` waits for another process's write of state.json before it gives up. */
const LOCK_WAIT_MS = 5_000;
/** A state.json.lock older than this belongs to a process that died holding it: a write takes milliseconds. */
const LOCK_STALE_MS = 10_000;

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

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
   * changes and writes while holding state.json.lock (see `locked()`); a read needs no lock, the file is replaced in one
   * step.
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
   * Run `fn` while this process alone holds state.json.lock. Synchronous like every caller expects: the wait between
   * tries blocks, for a few milliseconds each. A lock older than LOCK_STALE_MS was left by a process killed in the middle
   * of a write and is taken over.
   */
  private locked<T>(fn: () => T): T {
    const end = Date.now() + this.lockWaitMs;
    for (;;) {
      try {
        closeSync(openSync(this.lockPath, "wx", 0o600));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const at = statSync(this.lockPath, { throwIfNoEntry: false })?.mtimeMs;
      if (at !== undefined && Date.now() - at > LOCK_STALE_MS) {
        rmSync(this.lockPath, { force: true });
        continue;
      }
      if (Date.now() >= end)
        throw new Error(
          `${this.lockPath} has been held by another Loge process for more than ${Math.round(this.lockWaitMs / 1000)} s, ` +
            `so ${this.statePath} was not changed. Try again; a lock left by a process that was killed goes by itself after ${LOCK_STALE_MS / 1000} s.`,
        );
      pause(5 + Math.floor(Math.random() * 10));
    }
    try {
      return fn();
    } finally {
      rmSync(this.lockPath, { force: true });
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
