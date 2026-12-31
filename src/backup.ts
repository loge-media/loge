// loge export / loge import: the settings of an install (loge.yaml, secrets/, state.json, panel.db) as one gzip-compressed
// JSON file, for backup and for moving to another host. Service data (the services' volumes, media) is not part of it.
// Both take the run lock (src/lock.ts): a bundle is never read or written while an Apply or a plugin job is changing these
// files, and no run starts on a half-imported /data.
// Loge makes such files by itself, too, in <data>/backup: one a day (backupJob), and one before an import replaces the
// settings of an install.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { parse } from "yaml";
import { BackupError, decrypt, encrypt, isEncrypted, readPassphrase } from "./backup-crypt.ts";
import { versions } from "./catalog.ts";
import { type Ctx, type Outcome, ok } from "./ctx.ts";
import { syncDir, writeDurable, writeNew } from "./fsutil.ts";
import { acquireRunLock, LockedError } from "./lock.ts";
import { FOLLOWS, NOTHING_APPLIED } from "./panel/runner.ts";
import { cmpVersion, VERSION_TEXT } from "./version.ts";
import { ACCOUNTS_KEY, restoredAccounts } from "./wire/household.ts";

export const FORMAT = 1;

export interface Bundle {
  format: typeof FORMAT;
  /** the Loge version that wrote the bundle */
  loge: string;
  created: string;
  /** path below the data dir → base64 content */
  files: Record<string, string>;
}

export { BackupError };

const TOP = ["loge.yaml", "state.json", "panel.db"];
const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Left next to a secret by an interrupted write, or typed for a storage/access test and never saved. */
const TRANSIENT = /\.(tmp|trial)$/;
/** What an import replaces as a whole; loge.yaml goes first and comes back last (see importBundle). */
const LIVE = ["loge.yaml", "secrets", "state.json", "panel.db", "panel.db-wal", "panel.db-shm", "panel.db-journal"];
const PLACE = ["secrets", "state.json", "panel.db", "loge.yaml"];
const STAGE = ".import-";
const MAX_BUNDLE = 512 * 1024 * 1024;

/** Why a path may not be in a bundle; undefined for the four kinds Loge keeps there. */
export function pathProblem(p: string): string | undefined {
  if (TOP.includes(p)) return undefined;
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return "an absolute path";
  if (p.split(/[\\/]/).includes("..")) return "a path that leaves the data folder";
  const name = /^secrets\/([^/]+)$/.exec(p)?.[1];
  return name && SECRET_NAME.test(name) ? undefined : "not a file Loge keeps in a backup";
}

/** The files loge.yaml names: password and key files, a CA root. */
function namedFiles(yaml: Buffer | undefined): string[] {
  let c: unknown;
  try {
    c = yaml ? parse(yaml.toString("utf8")) : undefined;
  } catch {
    return [];
  }
  const at = (...keys: string[]) =>
    keys.reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), c);
  return [
    at("admin", "passwordFile"),
    at("storage", "nas", "passwordFile"),
    at("sources", "debrid", "keyFile"),
    at("access", "acme", "caRoot"),
  ].filter((v): v is string => typeof v === "string" && v.startsWith("/"));
}

/** The named files a bundle does not cover: those outside <data>/secrets, or missing from the bundle. */
function uncovered(dataDir: string, files: Map<string, Buffer>): string[] {
  const secrets = resolve(dataDir, "secrets");
  return namedFiles(files.get("loge.yaml")).filter(
    (p) => !(dirname(resolve(p)) === secrets && files.has(`secrets/${basename(p)}`)),
  );
}

/**
 * state.json for an import. Besides the panel's own keys it holds marks of what a run already did inside the services
 * ("this user exists", "this password is set"). On a host whose service volumes are new those marks are wrong and make
 * the next Apply skip the work, so only the panel's keys come along; what its runs did is about the old host's
 * services and stays out too. Instead it says that nothing is applied here yet.
 * The one exception is whose Jellyfin account belongs to which profile: a Jellyfin that is still there has the accounts,
 * and Loge takes none that it cannot tell for its own. `replaced` is the state.json the import replaces.
 */
export function portableState(state: Buffer | undefined, replaced?: Buffer): Buffer {
  const all = parseState(state);
  const old = ["panel.lastRun", "panel.lastApply", "panel.currentRun"];
  const keep = Object.fromEntries(Object.entries(all).filter(([k]) => k.startsWith("panel.") && !old.includes(k)));
  keep[FOLLOWS] = NOTHING_APPLIED;
  const accounts = restoredAccounts(all[ACCOUNTS_KEY], parseState(replaced)[ACCOUNTS_KEY]);
  if (Object.keys(accounts).length) keep[ACCOUNTS_KEY] = accounts;
  return Buffer.from(`${JSON.stringify(keep, null, 2)}\n`);
}

/** {} for none and for a damaged one: an import is also the way out of damaged settings. */
function parseState(state: Buffer | undefined): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(state?.toString("utf8") ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** A consistent copy of a SQLite database, also while the panel has it open (and with rows still in its WAL). */
function snapshotDb(path: string): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "loge-export-"));
  try {
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("VACUUM INTO ?").run(join(dir, "panel.db"));
    } finally {
      db.close();
    }
    return readFileSync(join(dir, "panel.db"));
  } catch (e) {
    throw new Error(`panel.db could not be copied: ${(e as Error).message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readIfThere(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

const two = (n: number) => String(n).padStart(2, "0");
const stamp = (t: Date) =>
  `${t.getFullYear()}${two(t.getMonth() + 1)}${two(t.getDate())}-${two(t.getHours())}${two(t.getMinutes())}`;

const backupDir = (dataDir: string) => join(dataDir, "backup");

interface Collected {
  files: Map<string, Buffer>;
  /** see Exported */
  skipped: string[];
}

/** What a bundle of `dataDir` holds. The caller has the run lock. */
function collect(dataDir: string): Collected {
  const files = new Map<string, Buffer>();
  const skipped: string[] = [];
  for (const n of ["loge.yaml", "state.json"]) {
    const b = readIfThere(join(dataDir, n));
    if (b) files.set(n, b);
  }
  const secrets = join(dataDir, "secrets");
  for (const n of existsSync(secrets) ? readdirSync(secrets).sort() : []) {
    if (TRANSIENT.test(n)) continue;
    const p = join(secrets, n);
    if (!SECRET_NAME.test(n) || !statSync(p, { throwIfNoEntry: false })?.isFile()) skipped.push(`secrets/${n}`);
    else {
      const b = readIfThere(p);
      if (b) files.set(`secrets/${n}`, b);
    }
  }
  if (existsSync(join(dataDir, "panel.db"))) files.set("panel.db", snapshotDb(join(dataDir, "panel.db")));
  return { files, skipped };
}

function pack(files: Map<string, Buffer>, now: Date): Buffer {
  const bundle: Bundle = {
    format: FORMAT,
    loge: versions.loge,
    created: now.toISOString(),
    files: Object.fromEntries([...files].map(([p, b]) => [p, b.toString("base64")])),
  };
  return gzipSync(Buffer.from(JSON.stringify(bundle)));
}

/** Mode 0600, and visible under its name only once it is complete. */
function save(path: string, data: Buffer): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeDurable(path, data, 0o600);
}

interface Made {
  data: Buffer;
  /** the file name it gets when nobody gives one */
  name: string;
  /** paths in the bundle */
  files: string[];
  /** entries of secrets/ that were left out (folders, names Loge would not write) */
  skipped: string[];
  /** files loge.yaml names that exist outside <data>/secrets and are therefore not in the bundle */
  outside: string[];
}

export interface Exported extends Omit<Made, "data" | "name"> {
  path: string;
}

/** The settings as a bundle, encrypted with a passphrase. Throws LockedError while a run holds the lock. */
function makeBundle(dataDir: string, now: Date, passphrase?: string): Made {
  if (!existsSync(join(dataDir, "loge.yaml")))
    throw new BackupError(
      `no config at ${join(dataDir, "loge.yaml")}, nothing to export (is the loge-data volume mounted at ${dataDir}?)`,
    );
  const lock = acquireRunLock(dataDir, "export");
  let from: Collected;
  try {
    from = collect(dataDir);
  } finally {
    lock.release();
  }
  const { files, skipped } = from;
  const plain = pack(files, now);
  return {
    data: passphrase === undefined ? plain : encrypt(plain, passphrase),
    name: `loge-${versions.loge}-${stamp(now)}.json.gz${passphrase === undefined ? "" : ".enc"}`,
    files: [...files.keys()],
    skipped,
    outside: uncovered(dataDir, files).filter((p) => existsSync(p)),
  };
}

/**
 * Write the bundle to `out` (a file, or a folder for the default name; default <data>/backup/), mode 0600.
 * Throws LockedError while a run holds the lock.
 */
export function exportBundle(
  dataDir: string,
  out?: string,
  now = new Date(),
  opts: { passphrase?: string } = {},
): Exported {
  const { data, name, ...made } = makeBundle(dataDir, now, opts.passphrase);
  let path = resolve(out ?? join(backupDir(dataDir), name));
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) path = join(path, name);
  save(path, data);
  return { path, ...made };
}

/** How many daily backups stay when loge.yaml does not say. */
const KEEP = 7;
/** The name of a daily backup, with its time; or what a killed job left of one. Nothing else in the folder is deleted. */
const AUTO = /^loge-auto-\d[0-9A-Za-z.-]*-(\d{8}-\d{4})\.json\.gz(\.\d+\.[0-9a-f]{8}\.tmp)?$/;

/**
 * The job "settings-backup": today's bundle in <data>/backup, then the oldest daily ones beyond `backup.keep` go. It runs
 * under the job's run lock. Damaged settings (an empty secret, a state.json cut short) fail the job before anything is
 * written or deleted, so that they never push out the good backups from before.
 */
export function backupJob(ctx: Pick<Ctx, "config" | "store">, now = new Date()): Outcome {
  const { dataDir } = ctx.store;
  const { files } = collect(dataDir);
  for (const [p, b] of files)
    if (!b.subarray(0, 100).toString("latin1").trim())
      throw new Error(`${join(dataDir, p)} is empty; no backup was made, the earlier ones stay`);
  const data = pack(files, now);
  unpack(data, "the backup");
  const dir = backupDir(dataDir);
  const name = `loge-auto-${versions.loge}-${stamp(now)}.json.gz`;
  save(join(dir, name), data);

  const old: { name: string; at: string }[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const [, at, part] = AUTO.exec(e.name) ?? [];
    if (!at || !e.isFile() || e.name === name) continue;
    if (part) rmSync(join(dir, e.name), { force: true });
    else old.push({ name: e.name, at });
  }
  // newest first; one from the future (the clock was ahead then) counts as the oldest, or it would stay for years
  const ahead = (at: string) => at > stamp(now);
  old.sort((a, b) => Number(ahead(a.at)) - Number(ahead(b.at)) || (a.at < b.at ? 1 : -1));
  const keep = ctx.config.backup?.keep ?? KEEP;
  const drop = old.slice(Math.max(keep, 1) - 1);
  for (const o of drop) rmSync(join(dir, o.name), { force: true });
  const kept = old.length - drop.length + 1;
  return ok(`kept ${kept} backup${kept === 1 ? "" : "s"} in ${dir}, newest ${name}`);
}

/** A copy of the settings an import is about to replace, under a name that is not taken. The import holds the run lock. */
function saveReplaced(dataDir: string, now = new Date()): NonNullable<Imported["previous"]> {
  try {
    const { files, skipped } = collect(dataDir);
    const data = pack(files, now);
    const base = join(backupDir(dataDir), `loge-${versions.loge}-${stamp(now)}`);
    let path = `${base}-before-import.json.gz`;
    for (let i = 2; existsSync(path); i++) path = `${base}-${i}-before-import.json.gz`;
    save(path, data);
    try {
      unpack(data, path);
      return { path, skipped };
    } catch (e) {
      return { path, skipped, problem: (e as Error).message };
    }
  } catch (e) {
    throw new BackupError(
      `the current settings could not be saved first, so nothing was replaced: ${(e as Error).message}. If a file in ${dataDir} is damaged, move it out of there and import again`,
    );
  }
}

/** Read and check a bundle, a file or its bytes, completely; nothing is written before this has passed. */
export function readBundle(from: string | Buffer, running = versions.loge, passphrase?: string): Unpacked {
  const name = typeof from === "string" ? from : "the input";
  const raw = typeof from === "string" ? readIfThere(from) : from;
  if (!raw) throw new BackupError(`no file at ${name}`);
  if (!isEncrypted(raw)) {
    // whoever gives one counts on a file nobody else could have written
    if (passphrase !== undefined)
      throw new BackupError(`${name} is not an encrypted export; leave out --passphrase-file to import it anyway`);
    return unpack(raw, name, running);
  }
  if (passphrase === undefined)
    throw new BackupError(`${name} is encrypted; give its passphrase with --passphrase-file FILE`);
  return unpack(decrypt(raw, passphrase, name), name, running);
}

interface Unpacked {
  bundle: Bundle;
  files: Map<string, Buffer>;
}

function unpack(raw: Buffer, file: string, running = versions.loge): Unpacked {
  let b: Partial<Bundle> | null;
  try {
    b = JSON.parse(gunzipSync(raw, { maxOutputLength: MAX_BUNDLE }).toString("utf8")) as Partial<Bundle> | null;
  } catch {
    throw new BackupError(
      `${file} is not a Loge export, or not a whole one (expected gzip-compressed JSON written by "loge export")`,
    );
  }
  if (typeof b !== "object" || b === null || Array.isArray(b)) throw new BackupError(`${file} is not a Loge export`);
  if (b.format !== FORMAT)
    throw new BackupError(
      `${file} has bundle format ${JSON.stringify(b.format) ?? "none"}; this Loge (${running}) reads format ${FORMAT}`,
    );
  if (typeof b.loge !== "string" || !VERSION_TEXT.test(b.loge))
    throw new BackupError(`${file} does not say which Loge version wrote it`);
  if (cmpVersion(b.loge, running) > 0)
    throw new BackupError(
      `the bundle was written by Loge ${b.loge}, this is Loge ${running}; use Loge ${b.loge} or newer to import it`,
    );
  if (typeof b.files !== "object" || b.files === null || Array.isArray(b.files))
    throw new BackupError(`${file} holds no files`);
  const files = new Map<string, Buffer>();
  for (const [p, v] of Object.entries(b.files)) {
    const why = pathProblem(p);
    if (why) throw new BackupError(`the bundle holds ${JSON.stringify(p)}: ${why}; nothing was imported`);
    const data = typeof v === "string" ? Buffer.from(v, "base64") : undefined;
    if (!data || data.toString("base64") !== v) throw new BackupError(`${p} in the bundle is not valid base64`);
    files.set(p, data);
  }
  if (!files.has("loge.yaml")) throw new BackupError("the bundle holds no loge.yaml");
  const db = files.get("panel.db");
  if (db && db.subarray(0, 16).toString("latin1") !== "SQLite format 3\0")
    throw new BackupError("panel.db in the bundle is not a SQLite database");
  const state = files.get("state.json");
  if (state) {
    let ok = false;
    try {
      const v: unknown = JSON.parse(state.toString("utf8"));
      ok = typeof v === "object" && v !== null && !Array.isArray(v);
    } catch {}
    if (!ok) throw new BackupError("state.json in the bundle is not a JSON object");
  }
  return { bundle: b as Bundle, files };
}

export interface Imported {
  bundle: Bundle;
  files: string[];
  /** an existing config was replaced (--force) */
  replaced: boolean;
  /** where the settings that were replaced are kept */
  previous?: {
    path: string;
    /** see Exported */
    skipped: string[];
    /** why an import would refuse that file: the settings were damaged */
    problem?: string;
  };
  /** files loge.yaml names that are neither among the imported secrets nor anywhere else on this host */
  missing: string[];
}

/**
 * Make `dataDir` hold the bundle's files: loge.yaml, secrets/, state.json and panel.db are replaced as a whole
 * (an old secret or database the bundle lacks does not survive), everything else in the folder stays. Of state.json
 * only the panel's keys and the profiles' accounts are taken (see portableState). No container is touched. Throws BackupError when a config exists and `force` is not set, LockedError while a run holds the lock.
 *
 * The new files are first written completely into a folder next to the live ones; only then the old ones are moved out
 * and the new ones in, by rename, and an error on the way moves everything back. loge.yaml leaves first and arrives
 * last, so a process killed between the renames leaves a folder without config, where the import can simply run again.
 * The settings of an install that is replaced are saved to <data>/backup before that; without that copy nothing is.
 */
export function importBundle(
  dataDir: string,
  from: string | Buffer,
  opts: {
    force?: boolean;
    running?: string;
    passphrase?: string;
    log?: (m: string) => void;
    rename?: typeof renameSync;
  } = {},
): Imported {
  const { bundle, files } = readBundle(from, opts.running, opts.passphrase);
  const rename = opts.rename ?? renameSync;
  mkdirSync(dataDir, { recursive: true });
  const lock = acquireRunLock(dataDir, "import", opts.log);
  let previous: Imported["previous"];
  let moved = false; // whether live files are out of their place
  try {
    const replaced = existsSync(join(dataDir, "loge.yaml"));
    if (replaced && !opts.force)
      throw new BackupError(
        `${join(dataDir, "loge.yaml")} exists: this Loge is set up already. Import with --force replaces its settings, secrets and panel accounts`,
      );
    // what an import that was killed left behind; the lock says none is running now
    for (const n of readdirSync(dataDir))
      if (n.startsWith(STAGE)) rmSync(join(dataDir, n), { recursive: true, force: true });

    if (replaced) previous = saveReplaced(dataDir);
    const state = files.get("state.json");
    const before = readIfThere(join(dataDir, "state.json"));
    if (state || before) files.set("state.json", portableState(state, before));
    const stage = mkdtempSync(join(dataDir, STAGE));
    try {
      const fresh = join(stage, "new");
      const old = join(stage, "old");
      mkdirSync(join(fresh, "secrets"), { recursive: true, mode: 0o700 });
      mkdirSync(old, { mode: 0o700 });
      for (const [p, data] of files) writeNew(join(fresh, p), data, 0o600);
      syncDir(join(fresh, "secrets"));
      syncDir(fresh);

      const out: string[] = [];
      const placed: string[] = [];
      lock.check(); // a run that took the lock over meanwhile keeps the files it is using
      try {
        for (const n of LIVE) {
          if (!lstatSync(join(dataDir, n), { throwIfNoEntry: false })) continue;
          rename(join(dataDir, n), join(old, n));
          moved = true;
          out.push(n);
        }
        for (const n of PLACE) {
          if (!existsSync(join(fresh, n))) continue;
          rename(join(fresh, n), join(dataDir, n));
          placed.push(n);
        }
      } catch (e) {
        for (const n of placed.reverse()) renameSync(join(dataDir, n), join(fresh, n));
        for (const n of out.reverse()) renameSync(join(old, n), join(dataDir, n));
        moved = false;
        throw e;
      }
      syncDir(dataDir);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    return {
      bundle,
      files: [...files.keys()],
      replaced,
      ...(previous ? { previous } : {}),
      missing: uncovered(dataDir, files).filter((p) => !existsSync(p)),
    };
  } catch (e) {
    if (!previous) throw e;
    if (moved)
      throw new Error(`${(e as Error).message}; the settings from before the import are in ${previous.path}`, {
        cause: e,
      });
    rmSync(previous.path, { force: true }); // everything is where it was
    throw e;
  } finally {
    lock.release();
  }
}

const count = (files: string[]) => {
  const secrets = files.filter((f) => f.startsWith("secrets/")).length;
  return [...files.filter((f) => !f.startsWith("secrets/")), `${secrets} secret${secrets === 1 ? "" : "s"}`].join(", ");
};

/** Exit code 2 for a BackupError, 3 while a run holds the lock (as `loge apply`); never prints file contents. */
async function command(what: string, body: () => void | Promise<void>): Promise<number> {
  try {
    await body();
    return 0;
  } catch (e) {
    if (e instanceof LockedError) {
      console.error(`${e.message}; ${what} again when it has finished`);
      return 3;
    }
    if (!(e instanceof BackupError)) throw e;
    console.error(e.message);
    return 2;
  }
}

/** Everything `stream` holds, refused when it is more than a bundle may be. */
export async function readAll(stream: AsyncIterable<Buffer>, max = MAX_BUNDLE): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size > max) throw new BackupError(`the input is larger than ${max} bytes, which no Loge export is`);
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function fromStdin(): Promise<Buffer> {
  const data = process.stdin.isTTY ? undefined : await readAll(process.stdin);
  if (!data?.length)
    throw new BackupError("no bundle on stdin: give a file, or pipe one in (with Docker: docker run -i ...)");
  return data;
}

/** Resolves once everything is handed over: the command ends with process.exit(). */
const toStdout = (data: Buffer) =>
  new Promise<void>((resolve, reject) => {
    process.stdout.once("error", reject); // whoever reads it stopped
    process.stdout.write(data, (e) => (e ? reject(e) : resolve()));
  });

/**
 * Whether a file at `path` would go with this container: `docker run … export --out /out` without a folder mounted there
 * writes into the container's own layer, which `--rm` deletes a moment later. Not for `docker exec` (there
 * process 1 is another one): that container goes on, and `docker cp` gets the file.
 */
export function goesWithContainer(
  path: string,
  at = {
    contained: existsSync("/.dockerenv") || existsSync("/run/.containerenv"), // the second: Podman
    main: process.pid === 1 || process.ppid === 1,
    mounts: () => readFileSync("/proc/self/mountinfo", "utf8"),
  },
): boolean {
  if (!at.contained || !at.main) return false;
  let dir = resolve(path);
  while (dir !== "/" && !existsSync(dir)) dir = dirname(dir);
  const real = realpathSync(dir);
  // the fifth field is the mount point, with a space as \040
  const points = at
    .mounts()
    .split("\n")
    .map((l) =>
      l.split(" ")[4]?.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(Number.parseInt(o, 8))),
    );
  return !points.some((m) => m && m !== "/" && (real === m || real.startsWith(`${m}/`)));
}

/** `loge export [--out FILE|-] [--passphrase-file FILE]`; with `-` stdout is the bundle and nothing else. */
export function exportCommand(dataDir: string, opts: { out?: string; passphraseFile?: string } = {}): Promise<number> {
  const piped = opts.out === "-";
  const say = piped ? console.error : console.log;
  return command("export", async () => {
    if (piped && process.stdout.isTTY)
      throw new BackupError("stdout is a terminal: send it to a file (> loge-backup.json.gz) or into a pipe");
    if (!piped && opts.out !== undefined && goesWithContainer(opts.out))
      throw new BackupError(
        `no folder of this host is mounted at ${resolve(opts.out)}, so the backup would be gone with this container; nothing was written. Add -v "$PWD":/out in front of the image and use --out /out, or send it to a file: --out - > loge-backup.json.gz`,
      );
    const passphrase = opts.passphraseFile === undefined ? undefined : readPassphrase(opts.passphraseFile);
    let r: Omit<Made, "data" | "name">;
    if (piped) {
      const made = makeBundle(dataDir, new Date(), passphrase);
      await toStdout(made.data);
      r = made;
      say(`Wrote the backup to stdout (${count(r.files)}).`);
    } else {
      const made = exportBundle(dataDir, opts.out, undefined, { passphrase });
      r = made;
      say(`Wrote ${made.path} (${count(r.files)}).`);
    }
    for (const s of r.skipped) say(`Not in the bundle: ${s} (not a secret file Loge wrote).`);
    for (const p of r.outside)
      say(`Not in the bundle: ${p} (loge.yaml names it, but it is outside ${join(dataDir, "secrets")}).`);
    say(
      passphrase === undefined
        ? "This file holds every secret of this install (the services' password, API keys, debrid key). Keep it as safe as a password."
        : "This file is encrypted. Nobody can open it without the passphrase, and nobody can recover that: keep it somewhere other than on this host.",
    );
  });
}

/** `loge import FILE|- [--force] [--passphrase-file FILE]` */
export async function importCommand(
  dataDir: string,
  file: string | undefined,
  opts: { force?: boolean; passphraseFile?: string } = {},
): Promise<number> {
  if (!file) {
    console.error("usage: loge import FILE|- [--force] [--passphrase-file FILE] [--data DIR]");
    return 2;
  }
  return command("import", async () => {
    const passphrase = opts.passphraseFile === undefined ? undefined : readPassphrase(opts.passphraseFile);
    const r = importBundle(dataDir, file === "-" ? await fromStdin() : file, {
      force: opts.force,
      passphrase,
      log: (m) => console.log(m),
    });
    console.log(
      `${r.replaced ? "Replaced the settings in" : "Restored the settings to"} ${dataDir} from a Loge ${r.bundle.loge} export of ${r.bundle.created} (${count(r.files)}).`,
    );
    if (r.previous) {
      console.log(
        `The settings that were replaced are in ${r.previous.path}; ${
          r.previous.problem
            ? `they were damaged, an import would refuse that file (${r.previous.problem}).`
            : `"loge import ${r.previous.path} --force" brings them back.`
        }`,
      );
      for (const s of r.previous.skipped)
        console.log(`Removed and not in that file: ${s} (not a secret file Loge wrote).`);
    }
    for (const p of r.missing)
      console.log(
        `loge.yaml names ${p}, which is not on this host (the secrets from the bundle are in ${join(dataDir, "secrets")}). Put the file there or change the path before Apply.`,
      );
    console.log("No container was changed. Now start Loge (restart it if it is running) and press Apply.");
  });
}
