// loge export / loge import: the settings of an install (loge.yaml, secrets/, state.json, panel.db) as one gzip-compressed
// JSON file, for backup and for moving to another host. Service data (the services' volumes, media) is not part of it.
// Both take the run lock (src/lock.ts): a bundle is never read or written while an Apply or a plugin job is changing these
// files, and no run starts on a half-imported /data.
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { parse } from "yaml";
import { versions } from "./catalog.ts";
import { syncDir, writeNew } from "./fsutil.ts";
import { acquireRunLock, LockedError } from "./lock.ts";
import { cmpVersion, VERSION_TEXT } from "./version.ts";

export const FORMAT = 1;

export interface Bundle {
  format: typeof FORMAT;
  /** the Loge version that wrote the bundle */
  loge: string;
  created: string;
  /** path below the data dir → base64 content */
  files: Record<string, string>;
}

/** Something the user has to change (wrong file, existing config, newer bundle); the commands exit with code 2. */
export class BackupError extends Error {}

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
 * the next Apply skip the work, so only the panel's keys come along; the last run is the old host's and stays out too.
 */
export function portableState(state: Buffer): Buffer {
  const all = JSON.parse(state.toString("utf8")) as Record<string, unknown>;
  const keep = Object.entries(all).filter(([k]) => k.startsWith("panel.") && k !== "panel.lastRun");
  return Buffer.from(`${JSON.stringify(Object.fromEntries(keep), null, 2)}\n`);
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

export interface Exported {
  path: string;
  /** paths in the bundle */
  files: string[];
  /** entries of secrets/ that were left out (folders, names Loge would not write) */
  skipped: string[];
  /** files loge.yaml names that exist outside <data>/secrets and are therefore not in the bundle */
  outside: string[];
}

/**
 * Write the bundle to `out` (a file, or a folder for the default name; default <data>/backup/), mode 0600.
 * Throws LockedError while a run holds the lock.
 */
export function exportBundle(dataDir: string, out?: string, now = new Date()): Exported {
  if (!existsSync(join(dataDir, "loge.yaml")))
    throw new BackupError(
      `no config at ${join(dataDir, "loge.yaml")}, nothing to export (is the loge-data volume mounted at ${dataDir}?)`,
    );
  const files = new Map<string, Buffer>();
  const skipped: string[] = [];
  const lock = acquireRunLock(dataDir, "export");
  try {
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
  } finally {
    lock.release();
  }

  const name = `loge-${versions.loge}-${stamp(now)}.json.gz`;
  let path = resolve(out ?? join(dataDir, "backup", name));
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) path = join(path, name);
  const bundle: Bundle = {
    format: FORMAT,
    loge: versions.loge,
    created: now.toISOString(),
    files: Object.fromEntries([...files].map(([p, b]) => [p, b.toString("base64")])),
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeNew(tmp, gzipSync(Buffer.from(JSON.stringify(bundle))), 0o600);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return { path, files: [...files.keys()], skipped, outside: uncovered(dataDir, files).filter((p) => existsSync(p)) };
}

/** Read and check a bundle completely; nothing is written before this has passed. */
export function readBundle(file: string, running = versions.loge): { bundle: Bundle; files: Map<string, Buffer> } {
  const raw = readIfThere(file);
  if (!raw) throw new BackupError(`no file at ${file}`);
  let b: Partial<Bundle> | null;
  try {
    b = JSON.parse(gunzipSync(raw, { maxOutputLength: MAX_BUNDLE }).toString("utf8")) as Partial<Bundle> | null;
  } catch {
    throw new BackupError(`${file} is not a Loge export (expected gzip-compressed JSON written by "loge export")`);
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
  /** files loge.yaml names that are neither among the imported secrets nor anywhere else on this host */
  missing: string[];
}

/**
 * Make `dataDir` hold the bundle's files: loge.yaml, secrets/, state.json and panel.db are replaced as a whole
 * (an old secret or database the bundle lacks does not survive), everything else in the folder stays. Of state.json
 * only the panel's keys are taken (see portableState). No container is
 * touched. Throws BackupError when a config exists and `force` is not set, LockedError while a run holds the lock.
 *
 * The new files are first written completely into a folder next to the live ones; only then the old ones are moved out
 * and the new ones in, by rename, and an error on the way moves everything back. loge.yaml leaves first and arrives
 * last, so a process killed between the renames leaves a folder without config, where the import can simply run again.
 */
export function importBundle(
  dataDir: string,
  file: string,
  opts: { force?: boolean; running?: string; log?: (m: string) => void; rename?: typeof renameSync } = {},
): Imported {
  const { bundle, files } = readBundle(file, opts.running);
  const state = files.get("state.json");
  if (state) files.set("state.json", portableState(state));
  const rename = opts.rename ?? renameSync;
  mkdirSync(dataDir, { recursive: true });
  const lock = acquireRunLock(dataDir, "import", opts.log);
  try {
    const replaced = existsSync(join(dataDir, "loge.yaml"));
    if (replaced && !opts.force)
      throw new BackupError(
        `${join(dataDir, "loge.yaml")} exists: this Loge is set up already. Import with --force replaces its settings, secrets and panel accounts`,
      );
    // what an import that was killed left behind; the lock says none is running now
    for (const n of readdirSync(dataDir))
      if (n.startsWith(STAGE)) rmSync(join(dataDir, n), { recursive: true, force: true });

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
      missing: uncovered(dataDir, files).filter((p) => !existsSync(p)),
    };
  } finally {
    lock.release();
  }
}

const count = (files: string[]) => {
  const secrets = files.filter((f) => f.startsWith("secrets/")).length;
  return [...files.filter((f) => !f.startsWith("secrets/")), `${secrets} secret${secrets === 1 ? "" : "s"}`].join(", ");
};

/** Exit code 2 for a BackupError, 3 while a run holds the lock (as `loge apply`); never prints file contents. */
function command(what: string, body: () => void): number {
  try {
    body();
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

/** `loge export [--out FILE]` */
export function exportCommand(dataDir: string, out: string | undefined): number {
  return command("export", () => {
    const r = exportBundle(dataDir, out);
    console.log(`Wrote ${r.path} (${count(r.files)}).`);
    for (const s of r.skipped) console.log(`Not in the bundle: ${s} (not a secret file Loge wrote).`);
    for (const p of r.outside)
      console.log(`Not in the bundle: ${p} (loge.yaml names it, but it is outside ${join(dataDir, "secrets")}).`);
    console.log(
      "This file holds every secret of this install (the services' password, API keys, debrid key). Keep it as safe as a password.",
    );
  });
}

/** `loge import FILE [--force]` */
export function importCommand(dataDir: string, file: string | undefined, force: boolean): number {
  if (!file) {
    console.error("usage: loge import FILE [--force] [--data DIR]");
    return 2;
  }
  return command("import", () => {
    const r = importBundle(dataDir, file, { force, log: (m) => console.log(m) });
    console.log(
      `${r.replaced ? "Replaced the settings in" : "Restored the settings to"} ${dataDir} from a Loge ${r.bundle.loge} export of ${r.bundle.created} (${count(r.files)}).`,
    );
    for (const p of r.missing)
      console.log(
        `loge.yaml names ${p}, which is not on this host (the secrets from the bundle are in ${join(dataDir, "secrets")}). Put the file there or change the path before Apply.`,
      );
    console.log("No container was changed. Now start Loge (restart it if it is running) and press Apply.");
  });
}
