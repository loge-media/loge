// The copies an update and a rollback make: Loge's settings (/data) and the volumes of services, each folder with a
// manifest of what belongs in it. Nothing is deleted before the copy that replaces it matches its manifest.
// Everything here is async: a long synchronous copy would stop the heartbeat of the run lock.
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  promises as fs,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { versions } from "./catalog.ts";
import type { ContainerSummary, Docker } from "./docker.ts";
import { syncDir, writeDurable } from "./fsutil.ts";
import { HELPER_LABEL } from "./helpers.ts";
import { withStateLock } from "./secrets.ts";
import { ensureImage } from "./storage.ts";

interface Sum {
  size: number;
  /** of the content; of the target for a symbolic link */
  sha256: string;
  link?: true;
}
export interface Manifest {
  v: 1;
  /** every file of the settings, by its path below `data` */
  data: Record<string, Sum>;
  /** every volume copied so far; written once all volumes of a service are complete, before it gets its new image */
  volumes: Record<string, Sum>;
}

export const updDir = (dataDir: string) => join(dataDir, "update");

/**
 * Not part of the copy of /data, and left alone by a restore: the copies themselves, and the bundles of `loge export`
 * (src/backup.ts), which a rollback must not delete.
 */
export const KEPT = new Set(["update", "backup"]);
/** Locks and half-written files belong to a running process, not to the settings. */
const isTransient = (name: string) => /^(run|state\.json)\.lock(\.|$)|\.tmp$/.test(name);
const entries = async (dir: string) => (await fs.readdir(dir)).filter((e) => !KEPT.has(e) && !isTransient(e));
const drop = (path: string) => fs.rm(path, { recursive: true, force: true });
/**
 * How long a restore waits for the lock of state.json: longer than a single write, nobody waits for an answer. The wait
 * blocks, and with it the heartbeat of the run lock (every 15 s, stale after 60 s): 15 + 20 s stays well below that.
 */
const RESTORE_LOCK_WAIT_MS = 20_000;

async function sumFile(path: string): Promise<Sum> {
  const st = await fs.lstat(path);
  const h = createHash("sha256");
  if (st.isSymbolicLink()) return { size: 0, sha256: h.update(await fs.readlink(path)).digest("hex"), link: true };
  let size = 0;
  for await (const b of createReadStream(path)) {
    h.update(b as Buffer);
    size += (b as Buffer).length;
  }
  return { size, sha256: h.digest("hex") };
}

async function sumTree(dir: string, below = ""): Promise<Record<string, Sum>> {
  const out: Record<string, Sum> = {};
  for (const e of await fs.readdir(join(dir, below), { withFileTypes: true })) {
    if (!below && (KEPT.has(e.name) || isTransient(e.name))) continue; // a helper of an older release copied those too
    const path = below ? `${below}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, await sumTree(dir, path));
    else if (e.isFile() || e.isSymbolicLink()) out[path] = await sumFile(join(dir, path));
  }
  return out;
}

/** On disk before it counts: a copy cut short by a power failure must not look finished. */
async function syncFile(path: string): Promise<void> {
  const f = await fs.open(path, "r");
  try {
    await f.sync();
  } finally {
    await f.close();
  }
}

const manifestPath = (copy: string) => join(copy, "manifest.json");
export const hasManifest = (copy: string) => existsSync(manifestPath(copy));

function readManifest(copy: string): Manifest {
  let m: Partial<Manifest> | undefined;
  try {
    m = JSON.parse(readFileSync(manifestPath(copy), "utf8")) as Partial<Manifest>;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error("the copy has no list of its contents, so nothing shows that it is complete");
  }
  if (m?.v !== 1 || typeof m.data !== "object" || typeof m.volumes !== "object")
    throw new Error("the list of what belongs to the copy is damaged");
  return m as Manifest;
}
const writeManifest = (copy: string, m: Manifest) =>
  writeDurable(manifestPath(copy), JSON.stringify(m, null, 1), 0o600);

export const copiedVolumesOf = (copy: string) => Object.keys(readManifest(copy).volumes);

/**
 * Throws a sentence unless everything the manifest names is there. `quick` compares names and sizes only (for the answer
 * to a click); before anything is deleted the contents are read as well.
 */
export async function checkCopy(copy: string, quick = false): Promise<Manifest> {
  const m = readManifest(copy);
  if (!Object.keys(m.data).length) throw new Error("the copy of the settings is empty");
  const all = [
    ...Object.entries(m.data).map(([f, s]) => [join("data", f), s, f] as const),
    ...Object.entries(m.volumes).map(([v, s]) => [join("volumes", `${v}.tar`), s, `the data of ${v}`] as const),
  ];
  for (const [path, want, what] of all) {
    const st = await fs.lstat(join(copy, path)).catch(() => undefined);
    if (!st) throw new Error(`the copy is incomplete: ${what} is missing`);
    const got = quick ? { ...want, size: want.link ? 0 : st.size } : await sumFile(join(copy, path));
    if (got.size !== want.size || got.sha256 !== want.sha256 || got.link !== want.link)
      throw new Error(`the copy is damaged: ${what} is not what was saved`);
  }
  return m;
}

async function copyEntries(from: string, to: string): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  for (const e of await entries(from))
    await fs.cp(join(from, e), join(to, e), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
}

/** `to` appears only once it is complete and on disk. */
export async function backupData(dataDir: string, to: string): Promise<void> {
  const part = `${to}.part`;
  for (const d of [to, part]) await drop(d);
  try {
    const data = join(part, "data");
    await copyEntries(dataDir, data);
    const sums = await sumTree(data);
    for (const [f, s] of Object.entries(sums)) if (!s.link) await syncFile(join(data, f));
    writeManifest(part, { v: 1, data: sums, volumes: {} });
    await fs.rename(part, to);
    syncDir(join(to, ".."));
  } catch (e) {
    await drop(part);
    throw e;
  }
}

/**
 * The settings copy made by the helper of an older release has no manifest. The release that just took over writes it:
 * that helper went on only after the whole copy was made, and nothing has used the copy since.
 */
export async function sealCopy(dataDir: string, copy: string): Promise<void> {
  if (hasManifest(copy)) return;
  const data = await sumTree(join(copy, "data"));
  for (const f of ["loge.yaml", "state.json", "panel.db"])
    if (!data[f] && existsSync(join(dataDir, f))) throw new Error(`the copy of the settings has no ${f}`);
  if (!Object.keys(data).length) throw new Error("the copy of the settings is empty");
  writeManifest(copy, { v: 1, data, volumes: {} });
}

/**
 * Checked, then copied next to the settings, then swapped in: a damaged copy or a full disk is found while the current
 * settings are still there.
 */
export async function restoreData(dataDir: string, copy: string): Promise<void> {
  const want = readManifest(copy).data;
  if (!Object.keys(want).length) throw new Error("the copy of the settings is empty");
  const staged = join(updDir(dataDir), "restoring");
  const aside = join(updDir(dataDir), "replaced");
  // left by a restore that was cut short; the caller's copy of how things were before it is what counts
  await drop(staged);
  await drop(aside);
  let swapped = false;
  try {
    await copyEntries(join(copy, "data"), staged);
    const got = await sumTree(staged);
    for (const [f, s] of Object.entries(want))
      if (got[f]?.sha256 !== s.sha256 || got[f]?.link !== s.link)
        throw new Error(`the copy of the settings is damaged: ${f} is ${got[f] ? "not what was saved" : "missing"}`);
    // The swap holds the lock of state.json (src/secrets.ts), inside the run lock the caller holds: a writer that is
    // between reading state.json and renaming its temp file over it finishes first, and one that starts later reads
    // the restored file. Without it such a write (the record of a `loge apply`, made after that run let go of the run
    // lock) would put the replaced settings back over the restored ones. Temp files stay where they are, like the lock
    // file.
    // Synchronous, so no other code of this process runs while the lock is held, and with it no heartbeat of the run
    // lock: inside, nothing but renames within one file system, whatever the size of the folders. Removing what was
    // replaced, which can take long on a slow disk, comes after, asynchronously.
    withStateLock(dataDir, () => swap(dataDir, staged, aside), RESTORE_LOCK_WAIT_MS);
    swapped = true;
    syncDir(dataDir);
  } finally {
    await drop(staged);
  }
  if (swapped) await drop(aside);
}

/**
 * Move the current settings aside and the staged ones into their place. If a rename fails half-way, the settings that
 * were there go back, so the data folder is never left with a mix; what cannot go back stays in `aside`.
 */
function swap(dataDir: string, staged: string, aside: string): void {
  mkdirSync(aside, { recursive: true, mode: 0o700 });
  const moved: string[] = [];
  const placed: string[] = [];
  try {
    for (const e of readdirSync(dataDir).filter((x) => !KEPT.has(x) && !isTransient(x))) {
      renameSync(join(dataDir, e), join(aside, e));
      moved.push(e);
    }
    for (const e of readdirSync(staged)) {
      renameSync(join(staged, e), join(dataDir, e));
      placed.push(e);
    }
  } catch (e) {
    const left: string[] = [];
    for (const n of placed)
      try {
        renameSync(join(dataDir, n), join(staged, n));
      } catch {
        left.push(n);
      }
    for (const n of moved)
      try {
        renameSync(join(aside, n), join(dataDir, n));
      } catch {
        left.push(n);
      }
    const more = left.length ? `; not put back: ${left.join(", ")} (the replaced ones are in ${aside})` : "";
    throw new Error(`the settings could not be swapped in (${(e as Error).message})${more}`);
  }
}

/** Gone in one step: a copy that is deleted half-way must not be taken for one that still counts. */
export async function dropCopy(copy: string): Promise<void> {
  const gone = `${copy}.dropped`;
  await drop(gone);
  if (existsSync(copy)) await fs.rename(copy, gone);
  await drop(gone);
}

/** Those of these volumes that exist and are not empty. Looks only: a volume that is not there is not created. */
export async function withData(docker: Docker, vols: string[]): Promise<string[]> {
  const out: string[] = [];
  const helper = versions.images.helper as string;
  for (const v of vols) {
    if (!(await docker.hasVolume(v))) continue;
    await ensureImage(docker, helper);
    const r = await docker.runOnce(helper, ["sh", "-c", 'x="$(ls -A /v)" && echo "entries:$x"'], [`${v}:/v:ro`]);
    if (r.code !== 0) throw new Error(`cannot look into volume ${v}: ${r.output.trim()}`);
    if (r.output.trim() !== "entries:") out.push(v);
  }
  return out;
}

/** The volumes of a copy: `source` is what is mounted at /data, for the helper that runs tar. */
export class VolumeCopies {
  private readonly docker: Docker;
  private readonly source: string;
  private readonly dataDir: string;
  private readonly log: (m: string) => void;
  constructor(docker: Docker, source: string, dataDir: string, log: (m: string) => void) {
    this.docker = docker;
    this.source = source;
    this.dataDir = dataDir;
    this.log = log;
  }

  private tar(cmd: string, binds: string[]) {
    const helper = versions.images.helper as string;
    return this.docker.runOnce(helper, ["sh", "-c", cmd], binds, undefined, undefined, 3600_000);
  }
  ready = () => ensureImage(this.docker, versions.images.helper as string, this.log);

  /**
   * Copy these volumes into the folder `copy` below <data>/update. All of them or none: they count once they are in the
   * manifest, which is written last.
   */
  async save(copy: string, vols: string[]): Promise<void> {
    const at = join(updDir(this.dataDir), copy);
    const dir = join(at, "volumes");
    await fs.mkdir(dir, { recursive: true });
    // a tar left running by a controller that died writes to a file of its own name, never into this one
    const part = `.${Date.now().toString(36)}.part`;
    for (const f of await fs.readdir(dir)) if (f.endsWith(".part")) await drop(join(dir, f));
    const sums: Record<string, Sum> = {};
    try {
      for (const v of vols) {
        const r = await this.tar(`tar -cf /b/update/${copy}/volumes/${v}.tar${part} -C /v .`, [
          `${v}:/v:ro`,
          `${this.source}:/b`,
        ]);
        if (r.code !== 0) throw new Error(`copy ${v}: ${r.output.trim()}`);
        await syncFile(join(dir, `${v}.tar${part}`));
        sums[v] = await sumFile(join(dir, `${v}.tar${part}`));
      }
      for (const v of vols) await fs.rename(join(dir, `${v}.tar${part}`), join(dir, `${v}.tar`));
      syncDir(dir);
      const m = readManifest(at);
      Object.assign(m.volumes, sums);
      writeManifest(at, m);
    } catch (e) {
      for (const v of vols) await drop(join(dir, `${v}.tar${part}`)).catch(() => {});
      throw e;
    }
  }

  /** Empty the volume and unpack its copy. Only for a copy that passed `checkCopy`. */
  async restore(copy: string, v: string): Promise<void> {
    this.log(`restore volume ${v} from update/${copy}`);
    const r = await this.tar(
      `rm -rf /v/..?* /v/.[!.]* /v/* && tar -xf /b/update/${copy}/volumes/${v}.tar -C /v && sync`,
      [`${v}:/v`, `${this.source}:/b:ro`],
    );
    if (r.code !== 0) throw new Error(`restore ${v}: ${r.output.trim()}`);
  }

  /** Stop what uses the volume; `before` hears of each container first. A tar left by a helper that died is removed. */
  async free(v: string, before: (id: string) => void = () => {}): Promise<void> {
    const users = await this.docker.call<ContainerSummary[]>(
      "GET",
      `/containers/json?all=1&filters=${encodeURIComponent(JSON.stringify({ volume: [v] }))}`,
    );
    for (const c of users) {
      if (c.Labels?.[HELPER_LABEL]) await this.docker.remove(c.Id);
      else if (c.State === "running" || c.State === "restarting") {
        before(c.Id);
        await this.docker.stop(c.Id);
      }
    }
  }
}
